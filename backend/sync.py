"""Yjs-compatible sync server in Python (pycrdt).

Write-behind persistence:
  WS updates only mark rooms dirty; a background flusher persists dirty rooms
  every WRITE_BEHIND_FLUSH_SECONDS and on last disconnect. A `kill -9` loses
  at most WRITE_BEHIND_FLUSH_SECONDS of edits (see the constant below).

No synchronous DB access runs on the event loop in the WS hot path:
  initial checks, room load, role/session/trash rechecks and the final save
  all go through `asyncio.to_thread`. Role, trash status and session live in
  room state and are invalidated on share/unshare/delete/logout.
"""
from __future__ import annotations

import asyncio
import difflib
import logging
import re
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from typing import Any, Literal
from urllib.parse import urlparse

from fastapi import HTTPException, WebSocket
from fastapi.websockets import WebSocketDisconnect
from pycrdt import Doc, Text

from backend import auth, db
from backend.constants import AWARE_MAX, CACHE_TTL, MAX_TXT, ROOMS_MAX, SESSION_RECHECK_TTL
from backend.services import quota as _quota
from backend.services.locks import _named_lock

log = logging.getLogger("typst.sync")


MSG_SYNC = 0
MSG_AWARENESS = 1
STEP1 = 0
STEP2 = 1
UPDATE = 2

# Max loss window on a hard crash (the documented kill -9 loss bound).
# Flush every 2s + on last disconnect.
WRITE_BEHIND_FLUSH_SECONDS = 2.0
# Short-lived quota cache in sync.py ONLY (quota internals stay in
# services/quota.py). Keyed by owner -> (is_over, monotonic_ts).
QUOTA_CACHE_TTL = 10.0
# Trash-status cache per room (invalidated on drop/kick/delete).
# TTL is 0 (revalidate on every WS message via to_thread): trash/delete must
# kick immediately, like every message did before the cache existed. The room
# still holds the last value (r["trashed"]) so flush/drop paths share state,
# but message guards never serve stale.
TRASH_CACHE_TTL = 0.0

rooms: dict[str, dict] = {}
_sess_cache: dict[str, tuple[str | None, float]] = {}
_quota_cache: dict[str, tuple[bool, float]] = {}
_flush_task: asyncio.Task | None = None

# A socket further behind than this many messages is closed (it reconnects and catches up by sync step 1).
SEND_QUEUE_MAX = 64
_outq: dict[WebSocket, asyncio.Queue] = {}
_pending: set[WebSocket] = set()  # registered sockets whose access is still being rechecked

# Guards the rooms dict and pin counts only: never held across DB I/O (a room
# loads under its own named lock, saves under the room's save_lock).
_ROOMS_LOCK = threading.RLock()


FILE_ROOM = "f:"  # room key of a project text file: f:<project_id>/<path> (services/file_rooms.py)


def _is_file(key: str) -> bool:
    return key.startswith(FILE_ROOM)


def _store(key: str) -> Any:
    """Where a room loads, saves and checks access: the docs table or a project file."""
    if _is_file(key):
        from backend.services import file_rooms
        return file_rooms
    return db


def _owner(key: str) -> str:
    return _store(key).owner(key, "") if _is_file(key) else _quota.doc_owner(key, "")


def _save(key: str, r: dict, yjs: bytes, text: str) -> None:
    if not _is_file(key):
        db.save_room(key, yjs, text)
        return
    from backend.services import file_rooms
    v = file_rooms.save_room(key, yjs, text, r.get("base"))  # RuntimeError: written elsewhere since, the flusher merges first
    if v:
        r["base"], r["file_text"] = v, text


def _doc_lock(r: dict) -> threading.Lock:
    """Per-room pycrdt guard (B2). All Doc accesses take this.

    Lazily created for rooms that predate the lock field; creation is
    serialized on _ROOMS_LOCK so two threads never install different locks.
    RLock: callers like _size_ok nest inside handle's locked sections.
    """
    lk = r.get("doc_lock")
    if lk is not None and hasattr(lk, "acquire") and hasattr(lk, "release"):
        return lk  # type: ignore[return-value]
    with _ROOMS_LOCK:
        lk = r.get("doc_lock")
        if lk is not None and hasattr(lk, "acquire") and hasattr(lk, "release"):
            return lk  # type: ignore[return-value]
        nl = threading.RLock()
        r["doc_lock"] = nl
        return nl  # type: ignore[return-value]


def _save_lock(r: dict) -> threading.RLock:
    """Orders snapshot + commit of one room (see _persist); writers of the doc row take it too."""
    return r.setdefault("save_lock", threading.RLock())


def _mark_quota_blocked(r: dict, blocked: bool) -> None:
    r["quota_blocked"] = blocked
    r["quota_blocked_at"] = time.monotonic() if blocked else 0.0


def save_status(doc_id: str) -> dict | None:
    """Visible save state for over-quota dirt (B4/G4-4).

    Returns None when no room is cached; otherwise
    {"dirty": bool, "quota_blocked": bool, "quota_blocked_at": float,
     "saved": float}. Over-quota dirt stays dirty + blocked (never silently
    persisted nor dropped); the next connect can surface this to the user.
    """
    r = rooms.get(doc_id)
    if not r:
        return None
    return {"dirty": bool(r.get("dirty")),
            "quota_blocked": bool(r.get("quota_blocked")),
            "quota_blocked_at": float(r.get("quota_blocked_at", 0.0)),
            "saved": float(r.get("saved", 0.0))}


def _quota_ok_sync(doc_id: str) -> bool:
    """Sync twin of _quota_ok_cached_async (persist/flush_all/disconnect).

    Shares _quota_cache (same TTL/owner keying) so all persist paths enforce
    the identical verdict. Fail-closed: any DB error -> False (keep dirty).
    """
    try:
        owner = _owner(doc_id)
    except Exception as e:
        log.warning("quota_sync owner failed for %s: %s", doc_id, e)
        return False
    if not owner:
        return False
    now = time.monotonic()
    hit = _quota_cache.get(owner)
    if hit and now - hit[1] < QUOTA_CACHE_TTL:
        return not hit[0]
    try:
        over = _quota.is_over_quota(owner)
    except Exception as e:
        log.warning("quota_sync check failed for %s: %s", doc_id, e)
        return hit[0] is False if hit else False
    _quota_cache[owner] = (over, now)
    if len(_quota_cache) > 5000:
        _quota_cache.clear()
    return not over


def read_var(data: bytes, pos: int) -> tuple[int, int]:
    n = s = 0
    while True:
        if pos >= len(data):
            raise ValueError("short")
        b = data[pos]
        pos += 1
        n |= (b & 0x7F) << s
        s += 7
        if not b & 0x80:
            return n, pos


def write_var(n: int) -> bytes:
    out = bytearray()
    while n > 127:
        out.append(0x80 | (n & 0x7F))
        n >>= 7
    out.append(n)
    return bytes(out)


def blob(*parts: bytes) -> bytes:
    return b"".join(parts)


def _load(doc_id: str) -> dict:
    """A room from the DB: the stored CRDT state brought up to the stored text by spans. The text is
    authoritative (a REST save or restore that died before its CRDT write leaves it newer), and spans keep
    the CRDT identities, so a client still holding that state never gets the text twice."""
    # A file's state, text and version come as one snapshot: a write in between would be seeded over.
    yjs, content, *version = _store(doc_id).get_room_state(doc_id)
    doc: Doc = Doc()
    if yjs:
        try:
            doc.apply_update(yjs)
        except Exception as e:
            log.warning("room %s: corrupt yjs, rebuild from content: %s", doc_id, e)
            doc = Doc()  # fresh: never append content onto half-applied state
    text = doc.get("typst", type=Text)
    old = str(text)
    spans = text_spans(old, content)
    if spans:
        with doc.transaction():
            apply_spans(text, old, spans)
    try:
        trashed_now = _store(doc_id).is_trashed(doc_id)
    except Exception as e:
        log.warning("room %s: trashed check failed, assume open: %s", doc_id, e)
        trashed_now = False
    now = time.monotonic()
    extra = {"base": version[0], "file_text": content, "max_len": _store(doc_id).max_len(doc_id)} if _is_file(doc_id) else {}
    return {**extra, "doc": doc, "conns": set(), "users": {}, "tokens": {}, "sess_at": {},
            "saved": now, "dirty": bool(spans), "dirty_since": now if spans else 0.0,
            "role_cache": {}, "trashed": trashed_now, "trashed_at": now,
            "text_len": len(content.encode("utf-8")), "doc_lock": threading.RLock(), "save_lock": threading.RLock(),
            "quota_blocked": False, "quota_blocked_at": 0.0, "pins": 0}


def room(doc_id: str, pin: bool = False) -> dict:
    """The live room of a doc, loaded once (room() runs in worker threads: parallel first connects must
    not create two Docs). pin=True keeps it cached until _unpin: a socket registering, an edit running."""
    with _ROOMS_LOCK:
        r = rooms.get(doc_id)
        if r is not None:
            r["pins"] = r.get("pins", 0) + pin
            return r
    with _named_lock(f"room:{doc_id}"):  # one loader per doc; its I/O never holds _ROOMS_LOCK
        with _ROOMS_LOCK:
            r = rooms.get(doc_id)
            if r is not None:
                r["pins"] = r.get("pins", 0) + pin
                return r
            if len(rooms) >= ROOMS_MAX:
                # Soft cap: drop the stalest idle clean room; dirty ones go once the flusher saved them.
                idle = [k for k, v in rooms.items() if not v["conns"] and not v.get("dirty") and not v.get("pins")]
                if idle:
                    rooms.pop(min(idle, key=lambda k: rooms[k].get("saved", 0.0)))
        r = _load(doc_id)
        with _ROOMS_LOCK:
            r["pins"] = int(pin)
            rooms[doc_id] = r
        if r["dirty"] and not r["trashed"]:
            _persist(doc_id, r)  # the new CRDT identities are saved at once; a dirty room is never evicted before
    return r


async def _pinned_room(doc_id: str) -> dict:
    """room(doc_id, pin=True) from a worker; a caller cancelled meanwhile still releases the pin."""
    task = asyncio.ensure_future(asyncio.to_thread(room, doc_id, True))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        def release(t: asyncio.Future) -> None:
            if not t.cancelled() and t.exception() is None:
                _unpin(t.result())
        task.add_done_callback(release)
        raise


def loading(doc_id: str) -> Any:
    """The loader lock of a doc's room: a REST write that changes the row without a room holds it,
    so a room loading meanwhile cannot save its older read over that write."""
    return _named_lock(f"room:{doc_id}")


def _hold(stack: ExitStack, doc_id: str) -> dict | None:
    """Pin a doc's open room and hold its save_lock until the stack closes: no flush lands in between."""
    with _ROOMS_LOCK:
        r = rooms.get(doc_id)
        if r is None:
            return None
        r["pins"] = r.get("pins", 0) + 1
    stack.callback(_unpin, r)
    stack.enter_context(_save_lock(r))
    return r


def reopen(doc_id: str) -> None:
    """A restored doc's room (if one outlived the trash) takes edits again. Under the loader lock, like
    trash_snapshots, and only while the row is still live: a newer trash keeps its barrier."""
    with loading(doc_id):
        r = rooms.get(doc_id)
        if r and not fresh_trashed(doc_id):
            with _doc_lock(r):
                r["trashed"] = r["trashing"] = False


@contextmanager
def held(doc_id: str) -> Iterator[dict | None]:
    """The open room of a doc (or None), pinned and its save_lock held: take it before a write transaction."""
    with ExitStack() as stack:
        yield _hold(stack, doc_id)


@contextmanager
def trash_snapshots(doc_ids: list[str]) -> Iterator[dict[str, tuple[bytes, str]]]:
    """For trash: the latest text of each open room, taken before the write transaction (save_locks
    sorted, like the accepts; no room lock inside the transaction). From the snapshot on the room takes
    no edit (it would be lost): until the trash fails, or for good once it committed (reopen on restore). Over-quota dirt was never saved: left out."""
    snaps: dict[str, tuple[bytes, str]] = {}
    closed: list[tuple[str, dict]] = []
    with ExitStack() as stack:
        try:
            for doc_id in sorted(doc_ids):
                stack.enter_context(loading(doc_id))  # no cold room opens past this snapshot
                r = _hold(stack, doc_id)
                if r is None:
                    continue
                with _doc_lock(r):
                    r["trashing"] = True
                    closed.append((doc_id, r))
                    if not r.get("quota_blocked"):
                        snaps[doc_id] = r["doc"].get_update(), str(r["doc"].get("typst", type=Text))
            yield snaps
        finally:
            for doc_id, r in closed:
                trashed = fresh_trashed(doc_id)  # committed: the barrier stays until a restore reopens the room (reopen)
                with _doc_lock(r):
                    r["trashed"], r["trashed_at"], r["trashing"] = trashed, time.monotonic(), trashed


def _unpin(r: dict) -> None:
    with _ROOMS_LOCK:
        r["pins"] = r.get("pins", 0) - 1


def _pop_idle(doc_id: str, r: dict) -> bool:
    """Forget a room nobody uses: no socket, no unsaved edit, no caller between lookup and use (pins)."""
    with _ROOMS_LOCK:
        if rooms.get(doc_id) is not r or r["conns"] or r.get("dirty") or r.get("pins"):
            return False
        rooms.pop(doc_id)
    _drop_locks(doc_id)
    return True


async def _role_async(r: dict, user: str, doc_id: str) -> str | None:
    """Cached role without blocking the loop (to_thread on miss)."""
    now = time.monotonic()
    hit = r.get("role_cache", {}).get(user)
    if hit and now - hit[1] < CACHE_TTL:
        return hit[0]
    try:
        role = await asyncio.to_thread(_store(doc_id).doc_role, user, doc_id)
    except Exception as e:
        log.warning("role_async %s/%s failed: %s", doc_id, user, e)
        return hit[0] if hit else None
    r.setdefault("role_cache", {})[user] = (role, now)
    return role

async def _session_async(token: str) -> str | None:
    """Cached session check without blocking the loop.

    Fail-closed: any DB exception -> None (no verified user), never a
    stale cached user. A stale True would admit a revoked/expired session.
    """
    now = time.monotonic()
    hit = _sess_cache.get(token)
    if hit and now - hit[1] < SESSION_RECHECK_TTL:
        return hit[0]
    try:
        current = await asyncio.to_thread(auth.verify_session, token)
    except Exception as e:
        log.warning("session_async verify failed: %s", e)
        return None
    _sess_cache[token] = (current, now)
    if len(_sess_cache) > 5000:
        _sess_cache.clear()
    return current


def fresh_trashed(doc_id: str) -> bool:
    """Trashed, or gone: a deleted doc has nothing to save into either."""
    try:
        return _store(doc_id).is_trashed(doc_id) if _is_file(doc_id) else db.trashed_or_gone(doc_id)
    except Exception as e:
        log.warning("trashed check failed for %s, keep open/dirty: %s", doc_id, e)
        return False


async def _trashed_async(doc_id: str, r: dict | None = None) -> bool:
    """Room-cached trash status without blocking the loop."""
    now = time.monotonic()
    if r is not None:
        if now - float(r.get("trashed_at", 0.0)) < TRASH_CACHE_TTL and "trashed" in r:
            return bool(r["trashed"])
    try:
        trashed = await asyncio.to_thread(_store(doc_id).is_trashed, doc_id)
    except Exception as e:
        log.warning("trashed_async failed for %s: %s", doc_id, e)
        if r is not None and "trashed" in r:
            return bool(r["trashed"])
        return False
    if r is not None:
        r["trashed"] = trashed
        r["trashed_at"] = now
    return trashed


def fresh_trashed_ok(doc_id: str) -> bool:
    # True when persisting is safe (doc not trashed).
    return not fresh_trashed(doc_id)


def drop_role_cache(username: str) -> None:
    # Drop cached roles for one user (share/unshare/rename).
    # B1-1: snapshot under _ROOMS_LOCK (room() workers mutate rooms).
    with _ROOMS_LOCK:
        _all = list(rooms.values())
    for r in _all:
        try:
            r.get("role_cache", {}).pop(username, None)
        except Exception as e:
            log.warning("drop_role_cache failed: %s", e)


def drop_sess_cache(username: str) -> None:
    # Drop cached session lookups for one user (logout/kick/rename).
    for tok, (u, _ts) in list(_sess_cache.items()):
        if u == username:
            _sess_cache.pop(tok, None)


def _drop_locks(doc_id: str) -> None:
    # Room gone: drop per-doc locks (lazy import keeps sync free of import cycles).
    try:
        from backend.services.locks import _drop_doc_locks
        _drop_doc_locks(doc_id)
    except Exception as e:
        log.warning("drop_locks %s failed: %s", doc_id, e)


def drop_sess_token(token: str) -> str | None:
    # Public API: drop one cached session token, return its user (logout path).
    hit = _sess_cache.pop(token, None)
    if hit and hit[0]:
        drop_sess_cache(hit[0])
        return hit[0]
    return hit[0] if hit else None

def invalidate_quota_cache(owner: str = "") -> None:
    """Drop quota cache entries.

    Call invalidate_quota_cache(owner) after quota-relevant writes
    (avatar, files, templates) so the WS path re-reads instead of serving a
    stale over/under-quota verdict for up to QUOTA_CACHE_TTL.
    """
    if owner:
        _quota_cache.pop(owner, None)
    else:
        _quota_cache.clear()


async def _quota_ok_cached_async(doc_id: str) -> bool:
    """Short-lived quota cache in sync.py ONLY.

    TTL = QUOTA_CACHE_TTL. Call invalidate_quota_cache(owner) after
    quota-relevant writes (avatar, files, templates) so the flusher
    re-reads instead of serving a stale verdict for up to QUOTA_CACHE_TTL.
    Exact stale semantics: a stale False (cached over-quota) keeps the room
    dirty and retries on the next flush; a stale True (cached not-over-quota)
    PERSISTS over-quota content — the flush proceeds and writes it — until
    the entry expires and the quota is rechecked. Quota internals stay in
    services/quota.py.
    """
    try:
        owner = await asyncio.to_thread(_owner, doc_id)
    except Exception as e:
        log.warning("quota_async owner failed for %s: %s", doc_id, e)
        return False
    if not owner:
        return False
    now = time.monotonic()
    hit = _quota_cache.get(owner)
    if hit and now - hit[1] < QUOTA_CACHE_TTL:
        return not hit[0]
    try:
        over = await asyncio.to_thread(_quota.is_over_quota, owner)
    except Exception as e:
        log.warning("quota_async check failed for %s: %s", doc_id, e)
        return hit[0] is False if hit else False
    _quota_cache[owner] = (over, now)
    if len(_quota_cache) > 5000:
        _quota_cache.clear()
    return not over


def _size_ok(room_or_doc: Any, payload: bytes, cached_len: int | None = None, limit: int = MAX_TXT) -> bool:
    """Cheaper size gate replacing the per-update full doc copy.

    Old path copied the whole doc (trial.apply_update(doc.get_update())) per
    keystroke. New path: one stringify of the live doc + payload-byte
    over-estimate; the exact trial copy runs only when near MAX_TXT (rare).
    Returns True when the update fits, False when it would exceed MAX_TXT.

    When passed a room dict, all Doc reads run under its doc_lock so a
    concurrent flusher snapshot (worker thread) cannot race the loop-thread
    apply path. A bare Doc keeps the legacy lock-free path (tests only).
    """
    try:
        if cached_len is not None and cached_len + len(payload) <= limit:
            return True
        if isinstance(room_or_doc, dict) and "doc" in room_or_doc:
            r = room_or_doc
            doc = r["doc"]
            with _doc_lock(r):
                cur_len = len(str(doc.get("typst", type=Text)).encode("utf-8"))
                if cur_len + len(payload) <= limit:
                    return True
                try:
                    src = doc.get_update()
                except Exception as e:
                    log.warning("size check trial failed, reject: %s", e)
                    return False
        else:
            doc = room_or_doc  # type: ignore[assignment]
            cur_len = len(str(doc.get("typst", type=Text)).encode("utf-8"))
            # Fast path: current text + raw payload bytes still fit. Payload
            # bytes over-estimate added chars (Yjs metadata), so this never
            # falsely rejects small edits; near-limit edits fall through to the
            # exact check below.
            if cur_len + len(payload) <= limit:
                return True
            # Near the limit: exact check via trial copy (rare).
            try:
                src = doc.get_update()
            except Exception as e:
                log.warning("size check trial failed, reject: %s", e)
                return False
        # Near the limit: exact check via trial copy (rare, lock-free: trial is local).
        try:
            trial: Doc = Doc()
            trial.apply_update(src)
            trial.apply_update(payload)
            exact = len(str(trial.get("typst", type=Text)).encode("utf-8"))
        except Exception as e:
            log.warning("size check trial failed, reject: %s", e)
            return False
        return exact <= limit
    except Exception as e:
        log.warning("size check failed, reject: %s", e)
        return False


def _mark_dirty(doc_id: str, r: dict) -> None:
    now = time.monotonic()
    r["dirty"] = True
    if not r.get("dirty_since"):
        r["dirty_since"] = now


async def _flush_one(doc_id: str, r: dict) -> bool:
    """Persist one dirty room via to_thread (flusher + disconnect path)."""
    if not r.get("dirty"):
        return True
    if not await asyncio.to_thread(_persist, doc_id, r):
        return False
    if _is_file(doc_id):
        try:
            await asyncio.to_thread(_store(doc_id).note_writers, doc_id, frozenset(u for u in r.pop("writers", ()) if u))
        except Exception as e:
            log.warning("file room %s writers failed: %s", doc_id, e)
        return True
    try:
        from backend.services.project_history import auto_document
        writers = frozenset(u for u in r.pop("writers", ()) if u)
        await asyncio.to_thread(auto_document, doc_id, frozenset(u for u in r.get("users", {}).values() if u), writers=writers)
    except Exception as e:
        log.warning("Project checkpoint %s failed: %s", doc_id, e)
    return True


async def _flusher_loop() -> None:
    try:
        while True:
            try:
                await asyncio.sleep(WRITE_BEHIND_FLUSH_SECONDS)
            except asyncio.CancelledError:
                break
            except Exception as e:
                log.warning("flusher sleep failed: %s", e)
                break
            try:
                await sync_file_rooms()
            except Exception as e:
                log.warning("file room sync failed: %s", e)
            # B1-1: snapshot + pops take _ROOMS_LOCK (creator holds it too).
            with _ROOMS_LOCK:
                _snapshot = list(rooms.items())
            for doc_id, r in _snapshot:
                if not r.get("dirty"):
                    continue
                try:
                    await _flush_one(doc_id, r)
                except asyncio.CancelledError:
                    return
                except Exception as e:
                    log.warning("flusher %s failed: %s", doc_id, e)
                _pop_idle(doc_id, r)
    except asyncio.CancelledError as e:
        log.debug("flusher loop cancelled: %s", e)
    except Exception as e:
        log.warning("flusher loop died: %s", e)


MERGE_BUDGET = 10_000_000  # token comparisons per merge: past it, changed blocks stay whole (fast, coarser)
_TOKEN = re.compile(r"\w+|\s+|.", re.S)


def _fine_spans(old: str, new: str) -> list[tuple[int, int, str]]:
    """text_spans split into changed words inside each changed block: two edits on one line stay apart,
    while one word changed on both sides stays one span (a clash, never a mix of both)."""
    out = []
    budget = MERGE_BUDGET
    for s, e, n in text_spans(old, new):
        a, b = _TOKEN.findall(old[s:e]), _TOKEN.findall(n)
        budget -= len(a) * len(b)
        if budget < 0:
            out.append((s, e, n))
            continue
        pos = [0]
        for t in a:
            pos.append(pos[-1] + len(t))
        for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
            if tag != "equal":
                out.append((s + pos[i1], s + pos[i2], "".join(b[j1:j2])))
    return out


def merge3(base: str, ours: str, theirs: str) -> str:
    """Their changes (base -> theirs) on top of ours (base -> ours); where both touched the same span, ours wins."""
    if ours == base or theirs == ours:
        return theirs
    if theirs == base:
        return ours
    mine = _fine_spans(base, ours)

    def clash(ts: int, te: int) -> bool:
        return any(max(ts, ms) < min(te, me) or (ts == te and ms <= ts <= me) or (ms == me and ts <= ms <= te)
                   for ms, me, _ in mine)

    out = ours
    for ts, te, new in sorted(_fine_spans(base, theirs), reverse=True):
        if clash(ts, te):
            continue
        d = sum(len(n) - (me - ms) for ms, me, n in mine if me <= ts)
        out = out[:ts + d] + new + out[te + d:]
    return out


def _merge_file(key: str, r: dict, version: str, theirs: str, force: bool) -> bytes | None:
    """Merge the file text written elsewhere into the room; returns the update to broadcast. Where the write
    and live edits touch the same span the write wins: it was acknowledged to its writer (accept, MCP, restore).
    The diffs run outside doc_lock (sockets take it on the event loop); the last try, still typed over, runs under it."""
    for attempt in range(3):
        with _doc_lock(r):
            ours = str(r["doc"].get("typst", type=Text))
        merged = theirs if force else merge3(r.get("file_text", ""), theirs, ours)
        spans = text_spans(ours, merged)
        with _doc_lock(r):
            text = r["doc"].get("typst", type=Text)
            if str(text) != ours:
                if attempt < 2:
                    continue
                ours = str(text)
                merged = theirs if force else merge3(r.get("file_text", ""), theirs, ours)
                spans = text_spans(ours, merged)
            return _apply_merge(key, r, text, ours, merged, spans, version, theirs)
    return None


def _apply_merge(key: str, r: dict, text: Text, ours: str, merged: str, spans: list, version: str, theirs: str) -> bytes | None:
    if spans:
        with r["doc"].transaction():
            apply_spans(text, ours, spans)
    r["base"], r["file_text"] = version, theirs
    r["text_len"] = len(merged.encode("utf-8"))
    if spans or merged != theirs:
        _mark_dirty(key, r)  # new CRDT identities are saved too, even when the file bytes stay
    return r["doc"].get_update() if spans else None


def _catch_up(key: str, r: dict, force: bool) -> bytes | None | Literal[False]:
    """Bring a file room up to the file; False when the file is gone. The merge is saved before it is broadcast,
    so a reload after eviction never recreates the same insertion with other CRDT identities."""
    with _save_lock(r):
        now = _store(key).current(key)
        if now is None:
            return False
        if now[0] == r.get("base") and not force:
            return None
        update = _merge_file(key, r, now[0], now[1], force)
        if r.get("dirty"):
            _persist(key, r)
        return update


async def sync_file_rooms(prefix: str = FILE_ROOM, force: bool = False) -> None:
    """Live file rooms follow writes from elsewhere (upload, proposal, MCP, restore); a gone file closes its room.
    force: the file text replaces the live text (a project restore)."""
    with _ROOMS_LOCK:
        live = [(k, r) for k, r in rooms.items() if k.startswith(prefix) and _is_file(k)]
    for key, r in live:
        update = await asyncio.to_thread(_catch_up, key, r, force)
        if update is False:
            r["dirty"] = False  # deleted, moved or no longer text: nothing to save it into
            await drop(key)
        elif update is not None:
            await bcast(r["conns"], None, blob(write_var(MSG_SYNC), write_var(UPDATE), write_var(len(update)), update))


async def flush_files(project_id: str) -> bool:
    """Save the project's open file rooms now (archive); False when one still holds unsaved text."""
    prefix = f"{FILE_ROOM}{project_id}/"
    await sync_file_rooms(prefix)  # a room behind its file merges first, else its save is refused
    with _ROOMS_LOCK:
        live = [(k, r) for k, r in rooms.items() if k.startswith(prefix)]
    for key, r in live:
        await asyncio.to_thread(_persist, key, r)
    return not any(r.get("dirty") for _, r in live)


async def kick_project_files(project_id: str, username: str) -> None:
    """Membership changed: the user's file-room connections reconnect with the new role (or not at all)."""
    with _ROOMS_LOCK:
        keys = [k for k in rooms if k.startswith(f"{FILE_ROOM}{project_id}/")]
    for k in keys:
        await kick_user(k, username)


def ensure_flusher() -> None:
    """Start the write-behind flusher task once per loop."""
    global _flush_task
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError as e:
        log.warning("ensure_flusher no running loop: %s", e)
        return
    if _flush_task is not None and not _flush_task.done():
        # Same loop? A task bound to a closed loop is done(); restart then.
        try:
            if _flush_task.get_loop() is loop:
                return
        except Exception as e:
            log.warning("ensure_flusher loop check failed: %s", e)
    try:
        _flush_task = loop.create_task(_flusher_loop(), name="sync-flusher")
    except Exception as e:
        log.warning("ensure_flusher start failed: %s", e)


_tasks: set = set()

async def stop_flusher() -> None:
    """Shutdown: stop the flusher; its in-flight save stays ordered by save_lock, flush_all follows."""
    if _flush_task is not None:
        _flush_task.cancel()
        try:
            await _flush_task
        except asyncio.CancelledError:
            pass


async def _detach(c: WebSocket) -> None:
    """A socket that cannot keep up or failed a send: forget it everywhere and close it (its handler exits)."""
    _outq.pop(c, None)
    with _ROOMS_LOCK:
        _all = list(rooms.values())
    for r in _all:
        r["conns"].discard(c)
        for _map in ("users", "tokens", "sess_at"):
            r.get(_map, {}).pop(c, None)
    try:
        await c.close(code=1011)
    except Exception as e:
        log.debug("detach close failed: %s", e)


async def _drain(c: WebSocket, q: asyncio.Queue) -> None:
    try:
        while not q.empty():
            await asyncio.wait_for(c.send_bytes(q.get_nowait()), 5.0)
    except Exception as e:
        log.warning("bcast send failed, drop conn: %s", e)
        await _detach(c)
    finally:
        if _outq.get(c) is q:
            _outq.pop(c)


def _spawn(coro: Any) -> None:
    t = asyncio.create_task(coro)
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


async def bcast(conns: set, mine: WebSocket | None, data: bytes) -> None:
    """One bounded, ordered send queue per socket: a slow reader is closed instead of piling up payloads."""
    for c in list(conns):
        if c is mine or c in _pending:
            continue
        q = _outq.get(c)
        if q is None:
            q = _outq[c] = asyncio.Queue(SEND_QUEUE_MAX)
            _spawn(_drain(c, q))
        try:
            q.put_nowait(data)
        except asyncio.QueueFull:
            log.warning("bcast: socket %d messages behind, drop conn", SEND_QUEUE_MAX)
            conns.discard(c)
            _spawn(_detach(c))


async def drop(doc_id: str) -> None:
    r = rooms.get(doc_id)
    if not r:
        return
    r.get("role_cache", {}).clear()
    r.pop("trashed", None)
    r["trashed_at"] = 0.0
    if r.get("dirty"):
        await asyncio.to_thread(_persist, doc_id, r)  # trashed: skips; over quota or failed: stays dirty
    # Over-quota dirt stays cached for the flusher: pop only when clean (never drop dirt), and never under a pin.
    if not r.get("dirty"):
        with _ROOMS_LOCK:
            if rooms.get(doc_id) is r and not r.get("pins"):
                rooms.pop(doc_id)
        _drop_locks(doc_id)
    for c in list(r["conns"]):
        try:
            await c.close(code=4403)
        except Exception as e:
            log.warning("drop %s: close failed: %s", doc_id, e)


async def kick_user(doc_id: str, username: str) -> None:
    r = rooms.get(doc_id)
    if not r:
        return
    for c in list(r["conns"]):
        if r.get("users", {}).get(c) == username:
            try:
                await c.close(code=4403)
            except Exception as e:
                log.warning("kick_user %s: close failed: %s", doc_id, e)
            r["conns"].discard(c)
            r.get("users", {}).pop(c, None)
            r.get("tokens", {}).pop(c, None)
            r.get("sess_at", {}).pop(c, None)
    r.get("role_cache", {}).pop(username, None)
    # Share/unshare invalidation: force trash re-read for remaining
    # conns (role change never implies trash change, but re-read is cheap
    # and keeps drop_role_cache/kick_user/drop coherent; delete path uses
    # drop() which already clears trash).
    r.pop("trashed", None)
    r["trashed_at"] = 0.0
    if not r["conns"] and r.get("dirty"):
        await asyncio.to_thread(_persist, doc_id, r)
    _pop_idle(doc_id, r)


async def kick_all(username: str) -> None:
    drop_sess_cache(username)
    with _ROOMS_LOCK:
        _ids = list(rooms)
    for doc_id in _ids:
        await kick_user(doc_id, username)


def drop_sess_hash(sid_hash: str) -> None:
    """Drop cached session entries whose token hash matches sid_hash (B5).

    The revoke endpoint only knows the stored token_hash, not the plaintext
    token that keys _sess_cache. Iterating + sha() comparison drops exactly
    the revoked entry; callers that only know the username keep using
    drop_sess_cache().
    """
    try:
        wanted = (sid_hash or "").strip().lower()
    except Exception as e:
        log.warning("drop_sess_hash normalize failed: %s", e)
        return
    if not wanted:
        return
    try:
        for tok in list(_sess_cache.keys()):
            try:
                if auth.sha(tok or "") == wanted:
                    _sess_cache.pop(tok, None)
            except Exception as e:
                log.warning("drop_sess_hash compare failed: %s", e)
    except Exception as e:
        log.warning("drop_sess_hash failed: %s", e)


async def kick_token_hash(sid_hash: str) -> None:
    """Actively close WS conns of one revoked session (B5).

    Single-revoke must kick idle WS clients immediately, not on their next
    message. Matches conns by sha(token) == sid_hash, closes with 4403 and
    drops their room bindings. Rooms that go idle but stay dirty are kept
    for the flusher retry (never silently dropped); clean idle rooms pop.
    """
    try:
        wanted = (sid_hash or "").strip().lower()
    except Exception as e:
        log.warning("kick_token_hash normalize failed: %s", e)
        return
    if not wanted:
        return
    drop_sess_hash(wanted)
    with _ROOMS_LOCK:
        _ids = list(rooms)
    for doc_id in _ids:
        r = rooms.get(doc_id)
        if not r:
            continue
        for c, tok in list(r.get("tokens", {}).items()):
            try:
                match = auth.sha(tok or "") == wanted
            except Exception as e:
                log.warning("kick_token_hash compare failed: %s", e)
                continue
            if not match:
                continue
            try:
                await c.close(code=4403)
            except Exception as e:
                log.warning("kick_token_hash %s: close failed: %s", doc_id, e)
            try:
                r["conns"].discard(c)
            except Exception as e:
                log.warning("kick_token_hash %s: conns discard failed: %s", doc_id, e)
            for _map in ("users", "tokens", "sess_at"):
                try:
                    r.get(_map, {}).pop(c, None)
                except Exception as e:
                    log.warning("kick_token_hash %s: %s cleanup failed: %s", doc_id, _map, e)
        _pop_idle(doc_id, r)


def _persist(doc_id: str, r: dict) -> bool:
    """The one save path of a room. save_lock orders snapshot and commit, so an older snapshot never lands
    after a newer one (nor after an accept, which writes the row under the same lock); dirty clears only
    when nothing changed since the snapshot.

    Over-quota dirt is never persisted nor dropped: it stays dirty + quota_blocked (save_status) and the
    result is False so callers retry instead of clearing. A trashed doc clears dirty without saving.
    """
    with _save_lock(r):
        if not r.get("dirty") or rooms.get(doc_id) is not r:
            return True  # clean: nothing to save; retired: a newer room of this doc may have saved since, this snapshot must not land
        if not fresh_trashed_ok(doc_id):
            r["dirty"] = False  # trashed or deleted: skip persist into trashed doc
            _mark_quota_blocked(r, False)
            return False
        if not _quota_ok_sync(doc_id):
            _mark_dirty(doc_id, r)
            _mark_quota_blocked(r, True)
            return False
        with _doc_lock(r):
            yjs, text = r["doc"].get_update(), str(r["doc"].get("typst", type=Text))
        try:
            _save(doc_id, r, yjs, text)
        except Exception as e:
            log.warning("persist %s: save failed, keep dirty: %s", doc_id, e)
            _mark_dirty(doc_id, r)
            _mark_quota_blocked(r, getattr(e, "status_code", 0) == 413)
            return False
        with _doc_lock(r):
            r["dirty"] = r["doc"].get_update() != yjs
            if not r["dirty"]:
                r["dirty_since"] = 0.0
            r["text_len"] = len(str(r["doc"].get("typst", type=Text)).encode("utf-8"))  # typing during the save counts
        r["saved"] = time.monotonic()
        _mark_quota_blocked(r, False)
    return True


def persist(doc_id: str) -> bool:
    """Save a cached room now (disconnect, REST/MCP paths); False when there is none or it could not be saved."""
    r = rooms.get(doc_id)
    return _persist(doc_id, r) if r else False


def flush_all() -> None:
    """Sync bulk flush (tests/shutdown); same rules as _persist, failures keep dirty for retry."""
    with _ROOMS_LOCK:
        _snapshot = list(rooms.items())
    for doc_id, r in _snapshot:
        if r.get("dirty") and rooms.get(doc_id) is r:
            if _is_file(doc_id) and _catch_up(doc_id, r, False) is not None:
                continue  # merged a write from elsewhere and saved (or the file is gone); the flusher may be stopped already
            _persist(doc_id, r)


def room_snapshot(doc_id: str) -> tuple[bytes, str] | None:
    r = rooms.get(doc_id)
    if not r:
        return None
    with _doc_lock(r):
        return r["doc"].get_update(), str(r["doc"].get("typst", type=Text))


def trash_row(con: sqlite3.Connection, doc_id: str, snaps: dict[str, tuple[bytes, str]]) -> None:
    """Mark a doc trashed inside the caller's transaction, with its room's latest text (trash_snapshots): unsaved live edits go to the trash with it."""
    snap = snaps.get(doc_id)
    if snap:
        con.execute("UPDATE docs SET yjs=?,content=?,trashed=1,updated_at=? WHERE id=?", (snap[0], snap[1], db.now_iso(), doc_id))
    else:
        con.execute("UPDATE docs SET trashed=1,updated_at=? WHERE id=?", (db.now_iso(), doc_id))


def room_text(doc_id: str) -> str | None:
    r = rooms.get(doc_id)
    if not r:
        return None
    try:
        # Read under the per-room lock (writer may apply_update on the loop).
        with _doc_lock(r):
            return str(r["doc"].get("typst", type=Text))
    except Exception as e:
        log.warning("room_text %s failed: %s", doc_id, e)
        return None


def text_spans(old: str, new: str) -> list[tuple[int, int, str]]:
    """Minimal (start, end, replacement) character spans turning old into new: line diff, trimmed to the changed characters."""
    if old == new:
        return []
    a, b = old.splitlines(True), new.splitlines(True)
    pos = [0]
    for line in a:
        pos.append(pos[-1] + len(line))
    spans = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        o, n = old[pos[i1]:pos[i2]], "".join(b[j1:j2])
        pre = 0
        while pre < min(len(o), len(n)) and o[pre] == n[pre]:
            pre += 1
        suf = 0
        while suf < min(len(o), len(n)) - pre and o[-1 - suf] == n[-1 - suf]:
            suf += 1
        spans.append((pos[i1] + pre, pos[i2] - suf, n[pre:len(n) - suf]))
    return spans


def apply_spans(text: Text, old: str, spans: list[tuple[int, int, str]]) -> None:
    """Apply spans of `old` to a Yjs text. pycrdt indexes UTF-8 bytes, not characters."""
    for start, end, new in sorted(spans, reverse=True):
        b0 = len(old[:start].encode())
        b1 = b0 + len(old[start:end].encode())
        if b1 > b0:
            del text[b0:b1]
        if new:
            text.insert(b0, new)


def _edit(doc_id: str, r: dict, fn: Any) -> tuple[str, str]:
    with _doc_lock(r):
        if r.get("trashing") or r.get("trashed"):
            raise HTTPException(410, "In trash - restore first")
        text = r["doc"].get("typst", type=Text)
        old = str(text)
        new = fn(old)
        spans = text_spans(old, new)
        if spans:
            with r["doc"].transaction():
                apply_spans(text, old, spans)
            r["text_len"] = len(new.encode("utf-8"))
            _mark_dirty(doc_id, r)
    return old, new


def edit_text(doc_id: str, fn: Any) -> tuple[str, str]:
    """fn(live text) -> new text, run under the room lock; only the changed spans enter the CRDT, so concurrent typing and cursors survive."""
    r = room(doc_id, pin=True)
    try:
        return _edit(doc_id, r, fn)
    finally:
        _unpin(r)


async def edit_doc(doc_id: str, fn: Any) -> tuple[str, str]:
    """edit_text + persist + broadcast to open editors. The edit is live either way; when it could not be
    saved the caller learns it (413 over quota, else 503) and the flusher keeps retrying."""
    r = await _pinned_room(doc_id)
    try:
        old, new = await asyncio.to_thread(_edit, doc_id, r, fn)
        if old == new and not r.get("dirty"):  # a repeated write after a failed save retries that save instead of claiming success
            return old, new
        saved = await asyncio.to_thread(_persist, doc_id, r)
        with _doc_lock(r):
            update = r["doc"].get_update()
        await bcast(r["conns"], None, blob(write_var(MSG_SYNC), write_var(UPDATE), write_var(len(update)), update))
    finally:
        _unpin(r)
    if not saved and r.get("dirty"):
        if r.get("quota_blocked"):
            raise HTTPException(413, "Quota exceeded: the edit is live but not saved")
        raise HTTPException(503, "The edit is live but not saved yet; it is retried")
    return old, new


def set_text(doc_id: str, r: dict, content: str) -> None:
    """The room text becomes `content` by spans: unchanged text keeps its CRDT identities, equal text changes nothing.
    The diff runs outside doc_lock (long repetitive text takes a while, and sockets take that lock on the event loop);
    it is applied only to the text it was computed for."""
    for attempt in range(3):
        with _doc_lock(r):
            old = str(r["doc"].get("typst", type=Text))
        spans = text_spans(old, content)
        with _doc_lock(r):
            text = r["doc"].get("typst", type=Text)
            if str(text) != old:
                if attempt < 2:
                    continue  # typed meanwhile: diff again against the new text
                old = str(text)  # still typing: the last try replaces the changed middle under the lock (linear, never a slow diff there)
                a = 0
                while a < min(len(old), len(content)) and old[a] == content[a]:
                    a += 1
                b = 0
                while b < min(len(old), len(content)) - a and old[-1 - b] == content[-1 - b]:
                    b += 1
                spans = [(a, len(old) - b, content[a:len(content) - b])] if old != content else []
            if spans:
                with r["doc"].transaction():
                    apply_spans(text, old, spans)
                r["text_len"] = len(content.encode("utf-8"))
                _mark_dirty(doc_id, r)
            return


async def replace_text(doc_id: str, content: str) -> None:
    """The room text becomes `content` (a REST save or restore already wrote the row); text and CRDT are then saved from one snapshot."""
    with _ROOMS_LOCK:
        r = rooms.get(doc_id)
        if not r:
            return  # the next load brings the stored CRDT state up to the new text by spans
        r["pins"] = r.get("pins", 0) + 1  # the room must stay the one that gets saved, also if its last editor leaves meanwhile
    try:
        await asyncio.to_thread(set_text, doc_id, r, content)  # the diff can take a while on long repetitive text: never on the event loop
        await publish(doc_id)
    finally:
        _unpin(r)


async def publish(doc_id: str) -> None:
    """Save the open room as it is now and send its state to the editors (its text was set already)."""
    r = rooms.get(doc_id)
    if not r:
        return
    await asyncio.to_thread(_persist, doc_id, r)
    with _doc_lock(r):
        update = r["doc"].get_update()
    await bcast(r["conns"], None, blob(write_var(MSG_SYNC), write_var(UPDATE),
                                       write_var(len(update)), update))


async def _close(ws: WebSocket, doc_id: str, code: int, why: str) -> None:
    try:
        await ws.close(code=code)
    except Exception as e:
        log.warning("handle %s: close after %s failed: %s", doc_id, why, e)


async def handle(ws: WebSocket, doc_id: str) -> None:
    # No synchronous DB on the event loop. Every DB touch below goes
    # through asyncio.to_thread (directly or via the _*_async helpers that
    # serve room-cached role/trash/session first).
    token = auth.cookie_token(ws.cookies, ws.headers.get("host", ""))
    try:
        user = await asyncio.to_thread(auth.verify_session, token)
        role = await asyncio.to_thread(_store(doc_id).doc_role, user or "", doc_id) if user else None
        trashed = await asyncio.to_thread(_store(doc_id).is_trashed, doc_id) if role else True
    except sqlite3.OperationalError as e:
        log.warning("handle %s: initial check busy: %s", doc_id, e)
        await ws.accept()
        await _close(ws, doc_id, 1011, "busy")
        return
    except Exception as e:
        log.warning("handle %s: initial check failed: %s", doc_id, e)
        await ws.accept()
        await _close(ws, doc_id, 1011, "init-fail")
        return
    if not role or trashed:
        await ws.accept()
        await _close(ws, doc_id, 4403, "no-access")
        return
    await ws.accept()
    origin = ws.headers.get("origin", "") or ws.headers.get("referer", "")
    host = ws.headers.get("host", "")
    if origin and urlparse(origin).netloc.lower() != host.split(",")[-1].strip().lower():
        await _close(ws, doc_id, 4403, "origin")
        return
    try:
        r = await _pinned_room(doc_id)
    except sqlite3.OperationalError as e:
        log.warning("handle %s: room load busy: %s", doc_id, e)
        await _close(ws, doc_id, 1011, "room-busy")
        return
    except Exception as e:
        log.warning("handle %s: room load failed: %s", doc_id, e)
        await _close(ws, doc_id, 1011, "room-fail")
        return
    doc: Doc = r["doc"]
    # Hold role, trash status and session in room state: users/tokens/
    # sess_at bind each WS to its user + token + last check (used for precise
    # cleanup on bcast-fail/kick/disconnect; the session verdict itself comes
    # from the shared _sess_cache in sync.py via _session_async, invalidated
    # on logout/kick/rename so revoked tokens die on next message).
    _pending.add(ws)  # kicks find it, broadcasts skip it until the recheck below passed
    r["conns"].add(ws)
    r.setdefault("users", {})[ws] = user
    r.setdefault("tokens", {})[ws] = token
    r.setdefault("sess_at", {})[ws] = time.monotonic()
    _unpin(r)
    # Surface a pending over-quota block on the next connect (logs +
    # save_status()). The dirt stays cached; the flusher keeps retrying.
    if r.get("quota_blocked"):
        log.warning("handle %s: over-quota dirt pending (save blocked, retrying)", doc_id)
    ensure_flusher()
    aware_n = 0
    aware_win = time.monotonic()
    try:
        # A revocation between the handshake and the registration above missed this socket: check again.
        role = await asyncio.to_thread(_store(doc_id).doc_role, user or "", doc_id)
        if not role or await asyncio.to_thread(auth.verify_session, token) != user or await _trashed_async(doc_id, r):
            await _close(ws, doc_id, 4403, "revoked")
            return
        r.setdefault("role_cache", {})[user or ""] = (role, time.monotonic())
        _pending.discard(ws)
        try:
            # State vector under the per-room lock (flusher snapshots in workers).
            with _doc_lock(r):
                sv = doc.get_state()
        except Exception as e:
            log.warning("handle %s: get_state failed: %s", doc_id, e)
            await _close(ws, doc_id, 1011, "state")
            return
        try:
            await ws.send_bytes(blob(write_var(MSG_SYNC), write_var(STEP1),
                                     write_var(len(sv)), sv))
        except Exception as e:
            log.warning("handle %s: step1 send failed: %s", doc_id, e)
            return
        while True:
            try:
                data = await ws.receive_bytes()
            except (WebSocketDisconnect, RuntimeError) as e:
                log.debug("handle %s: disconnect during receive: %s", doc_id, e)
                break
            except Exception as e:
                log.warning("handle %s: receive failed: %s", doc_id, e)
                break
            # Parse first (sync, no yield) so UPDATE stays atomic.
            # Fresh trash revalidation happens on STEP1 (no mutate yet, yield
            # safe); UPDATE uses room-cached trash/role/session only (no DB
            # when caches are fresh -> no yield -> no cancellation loss on
            # close races, no loop blocker under load). API mutations
            # (share/unshare/delete/logout) already kick/close + invalidate,
            # so cached verdicts here are safe.
            if len(data) > 2 * 1024 * 1024:
                await _close(ws, doc_id, 4409, "oversize-payload")
                break
            try:
                t, p = read_var(data, 0)
            except (ValueError, IndexError) as e:
                log.debug("handle %s: bad varint, skip: %s", doc_id, e)
                continue
            if t == MSG_SYNC:
                try:
                    st, p = read_var(data, p)
                    ln, p = read_var(data, p)
                except (ValueError, IndexError) as e:
                    log.debug("handle %s: bad sync header, skip: %s", doc_id, e)
                    continue
                if ln < 0 or p + ln > len(data):
                    continue
                payload = data[p:p + ln]
                if st == STEP1:
                    # Fresh trash here (yield safe, no mutate yet). This is
                    # what kicks trashed-doc connections promptly.
                    if await _trashed_async(doc_id, r):
                        await _close(ws, doc_id, 4403, "trash")
                        break
                    sess = await _session_async(token)
                    if sess is None:
                        await _close(ws, doc_id, 4403, "session-expiry")
                        break
                    role_now = await _role_async(r, user or "", doc_id)
                    if not role_now:
                        await _close(ws, doc_id, 4403, "role-loss")
                        break
                    try:
                        # Diff under the per-room lock (no await while holding).
                        with _doc_lock(r):
                            diff = doc.get_update(payload)
                    except Exception as e:
                        log.warning("handle %s: step1 diff failed: %s", doc_id, e)
                        continue
                    try:
                        await ws.send_bytes(blob(write_var(MSG_SYNC), write_var(STEP2),
                                                 write_var(len(diff)), diff))
                    except Exception as e:
                        log.warning("handle %s: step2 send failed: %s", doc_id, e)
                        break
                elif st in (STEP2, UPDATE) and payload:
                    # Hot path: cached-only guards (no DB when fresh -> no
                    # yield -> atomic apply, no cancellation loss, no blocker).
                    sess = await _session_async(token)
                    if sess is None:
                        await _close(ws, doc_id, 4403, "session-expiry")
                        break
                    role_now = await _role_async(r, user or "", doc_id)
                    if not role_now or r.get("trashed", False):
                        await _close(ws, doc_id, 4403, "role-loss")
                        break
                    if role_now == "reviewer":
                        continue
                    # Cheaper size gate (no full doc copy unless near limit).
                    # Room-locked variant (serializes vs flusher snapshots).
                    if not _size_ok(r, payload, r.get("text_len"), r.get("max_len", MAX_TXT)):
                        await _close(ws, doc_id, 4409, "MAX_TXT")
                        break
                    try:
                        # Atomic apply under the per-room lock; a room being trashed takes nothing (it would be lost).
                        with _doc_lock(r):
                            refused = r.get("trashing", False)
                            if not refused:
                                doc.apply_update(payload)
                    except Exception as e:
                        log.warning("handle %s: apply_update failed: %s", doc_id, e)
                        continue
                    if refused:
                        await _close(ws, doc_id, 4403, "trash")
                        break
                    try:
                        with _doc_lock(r):
                            r["text_len"] = len(str(doc.get("typst", type=Text)).encode("utf-8"))
                    except Exception as e:
                        log.warning("handle %s: text_len update failed: %s", doc_id, e)
                    # Write-behind: mark dirty only. The flusher persists
                    # every WRITE_BEHIND_FLUSH_SECONDS; the final disconnect
                    # below flushes immediately. No DB here.
                    _mark_dirty(doc_id, r)
                    r.setdefault("writers", set()).add(user)
                    try:
                        await bcast(r["conns"], ws, blob(write_var(MSG_SYNC), write_var(UPDATE),
                                                         write_var(len(payload)), payload))
                    except Exception as e:
                        log.warning("handle %s: bcast failed: %s", doc_id, e)
            elif t == MSG_AWARENESS:
                if len(data) > AWARE_MAX:
                    continue
                _now = time.monotonic()
                if _now - aware_win >= 1.0:
                    aware_win, aware_n = _now, 0
                aware_n += 1
                if aware_n > 60:
                    continue  # awareness flood: drop, keep connection
                sess = await _session_async(token)
                if sess is None:
                    await _close(ws, doc_id, 4403, "session-expiry")
                    break
                role_now = await _role_async(r, user or "", doc_id)
                if not role_now or r.get("trashed", False):
                    await _close(ws, doc_id, 4403, "role-loss")
                    break
                try:
                    await bcast(r["conns"], ws, data)
                except Exception as e:
                    log.warning("handle %s: awareness bcast failed: %s", doc_id, e)
    except sqlite3.OperationalError as e:
        log.warning("handle %s: loop busy: %s", doc_id, e)
        await _close(ws, doc_id, 1011, "loop-busy")
    except (WebSocketDisconnect, RuntimeError) as e:
        log.debug("handle %s: disconnect: %s", doc_id, e)
    except Exception as e:
        log.warning("handle %s: loop failed: %s", doc_id, e)
    finally:
        try:
            r["conns"].discard(ws)
        except Exception as e:
            log.warning("handle %s: conns discard failed: %s", doc_id, e)
        for _map in ("users", "tokens", "sess_at"):
            try:
                r.get(_map, {}).pop(ws, None)
            except Exception as e:
                log.warning("handle %s: %s cleanup failed: %s", doc_id, _map, e)
        # Write-behind: flush on last disconnect, in a worker (a busy save never stalls other sockets).
        # Loss window = WRITE_BEHIND_FLUSH_SECONDS.
        if r.get("dirty") and not r["conns"]:
            try:
                await asyncio.to_thread(_persist, doc_id, r)
            except Exception as e:
                log.warning("handle %s: final flush failed, the flusher retries: %s", doc_id, e)
        _outq.pop(ws, None)
        _pending.discard(ws)
        _pop_idle(doc_id, r)
