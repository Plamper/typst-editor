"""Zotero account credentials, library browsing, project .bib syncing (pull, optional push, background), and citation import."""
from __future__ import annotations

import asyncio
import json
import logging
import re
from typing import Any

from fastapi import HTTPException

from backend import db
from backend.constants import MAX_BIB_TXT
from backend.services import project_files, project_git, projects, quota, zotero_bib, zotero_client

log = logging.getLogger("typst.zotero")

AUTO_SYNC_SECONDS = 300  # background sync of every .bib with auto sync on
LOCAL_CHANGES = "local_changes"  # last_error of a pull-only link whose file was edited since its last sync
_busy: set[tuple[str, str]] = set()  # (project, path) syncing right now: one sync per file at a time


def get_status(user: str) -> dict[str, Any]:
    con = db.connect()
    try:
        row = con.execute(
            "SELECT zotero_user_id, zotero_username, connected_at, access, key_error FROM zotero_accounts WHERE username=?",
            (user,),
        ).fetchone()
    finally:
        con.close()
    if not row:
        return {"connected": False, "zotero_user_id": "", "zotero_username": "", "connected_at": "", "access": {}, "key_error": ""}
    return {
        "connected": True,
        "zotero_user_id": row["zotero_user_id"],
        "zotero_username": row["zotero_username"],
        "connected_at": row["connected_at"],
        "access": json.loads(row["access"] or "{}"),
        "key_error": row["key_error"],
    }


def _load_creds(user: str) -> tuple[str, str, str]:
    """Return (zotero_user_id, zotero_username, api_key) or raise 400/401."""
    con = db.connect()
    try:
        row = con.execute(
            "SELECT zotero_user_id, zotero_username, api_key_enc FROM zotero_accounts WHERE username=?",
            (user,),
        ).fetchone()
    finally:
        con.close()
    if not row:
        raise HTTPException(400, "Connect your Zotero API key in Settings first")
    api_key = project_git.unseal(row["api_key_enc"])
    if not api_key:
        raise zotero_client.KeyRejected(401, "Stored Zotero API key could not be read - please reconnect in Settings")
    return row["zotero_user_id"], row["zotero_username"], api_key


def _access(user: str) -> dict[str, Any]:
    con = db.connect()
    try:
        row = con.execute("SELECT access FROM zotero_accounts WHERE username=?", (user,)).fetchone()
    finally:
        con.close()
    return json.loads(row["access"] or "{}") if row else {}


async def connect(user: str, api_key: str) -> dict[str, Any]:
    info = await zotero_client.verify_key(api_key)
    sealed = project_git.seal(api_key.strip())
    now = db.now_iso()

    def _save() -> None:
        with db.tx() as con:
            con.execute(
                "INSERT INTO zotero_accounts(username,zotero_user_id,zotero_username,api_key_enc,connected_at,access,key_error) "
                "VALUES (?,?,?,?,?,?,'') ON CONFLICT(username) DO UPDATE SET "
                "zotero_user_id=excluded.zotero_user_id, zotero_username=excluded.zotero_username, "
                "api_key_enc=excluded.api_key_enc, connected_at=excluded.connected_at, access=excluded.access, key_error=''",
                (user, info["user_id"], info["username"], sealed, now, json.dumps(info["access"])),
            )

    await asyncio.to_thread(_save)
    return {
        "connected": True,
        "zotero_user_id": info["user_id"],
        "zotero_username": info["username"],
        "connected_at": now,
        "access": info["access"],
        "key_error": "",
    }


def disconnect(user: str) -> dict[str, bool]:
    with db.tx() as con:
        con.execute("DELETE FROM zotero_accounts WHERE username=?", (user,))
    return {"ok": True}


async def list_libraries(user: str) -> dict[str, Any]:
    uid, uname, api_key = await asyncio.to_thread(_load_creds, user)
    access = await asyncio.to_thread(_access, user)
    groups = await zotero_client.list_groups(uid, api_key)
    libraries: list[dict[str, Any]] = []
    if not access or zotero_client._as_dict(access.get("user")).get("library"):
        libraries.append({
            "type": "user",
            "id": uid,
            "name": uname or "My Library",
            "num_items": 0,
        })
    for g in groups:
        libraries.append({
            "type": "group",
            "id": g["id"],
            "name": g["name"],
            "num_items": g["num_items"],
        })
    return {"libraries": libraries}


async def list_collections(user: str, library_type: str, library_id: str) -> dict[str, Any]:
    uid, _, api_key = await asyncio.to_thread(_load_creds, user)
    if library_type == "user" and library_id != uid:
        raise HTTPException(403, "Cannot access another user's personal Zotero library")
    cols = await zotero_client.list_collections(library_type, library_id, api_key)
    return {"collections": cols}


def _bib_header(library_name: str, collection_name: str, now: str) -> str:
    label = f"{library_name} / {collection_name}" if collection_name else library_name
    safe_label = label.replace("\r", " ").replace("\n", " ").strip()
    return f"% Synced from Zotero ({safe_label}) on {now[:19]}Z\n\n" if safe_label else f"% Synced from Zotero on {now[:19]}Z\n\n"


def _require_bib_path(path: str) -> str:
    cleaned = project_files.clean(path, new=False)
    if not cleaned.lower().endswith(".bib"):
        raise HTTPException(400, "Zotero sync targets must end with .bib")
    return cleaned


def _file_version(project_id: str, path: str) -> str:
    con = db.connect()
    try:
        row = con.execute("SELECT version FROM project_files WHERE project_id=? AND path=?", (project_id, path)).fetchone()
    finally:
        con.close()
    return row["version"] if row else ""


def _require_project_edit(project_id: str, user: str) -> None:
    con = db.connect()
    try:
        projects.require(con, project_id, user, edit=True)
    finally:
        con.close()


def _mapping(exported: dict[str, Any]) -> str:
    """citekey -> Zotero item key, item version and digest of the text Zotero exported: the base of the next push."""
    out = {}
    for citekey, item in exported["items"].items():
        entries = zotero_bib.parse(item["biblatex"])
        out[citekey] = {"k": item["key"], "v": item["version"], "h": zotero_bib.digest(entries[0]) if entries else ""}
    return json.dumps(out)


async def link_and_sync(project_id: str, user: str, *, path: str, library_type: str, library_id: str,
                        library_name: str = "", collection_key: str = "", collection_name: str = "",
                        version: str = "") -> dict[str, Any]:
    cleaned_path = _require_bib_path(path)
    if (project_id, cleaned_path) in _busy:
        raise HTTPException(409, "A Zotero sync of this file is already running")
    _busy.add((project_id, cleaned_path))
    try:
        await asyncio.to_thread(_require_project_edit, project_id, user)
        existing = await asyncio.to_thread(_file_version, project_id, cleaned_path)
        if existing and existing != version:  # replacing needs the version the user saw: a save since then asks again
            raise HTTPException(409, {"code": "file_exists", "version": existing, "message": f"{cleaned_path} already exists"})
        uid, uname, api_key = await asyncio.to_thread(_load_creds, user)
        if library_type == "user" and library_id != uid:
            raise HTTPException(403, "Cannot link another user's personal Zotero library")

        exported = await zotero_client.export_biblatex(
            library_type, library_id, api_key, collection_key=collection_key, since_version=0
        )
        now = db.now_iso()
        lib_label = library_name.strip() or (uname or "My Library" if library_type == "user" else f"Group {library_id}")
        col_label = collection_name.strip()
        payload = (_bib_header(lib_label, col_label, now) + exported["biblatex"]).encode("utf-8")
        if len(payload) > MAX_BIB_TXT:
            raise HTTPException(413, "Zotero BibLaTeX export exceeds the 2 MB .bib file limit")

        written = await asyncio.to_thread(project_files.write, project_id, cleaned_path, payload, user, version_=existing or None)

        def _record_link() -> None:
            with db.tx() as con:
                con.execute(
                    "INSERT INTO zotero_links(project_id,path,linked_by,library_type,library_id,library_name,"
                    "collection_key,collection_name,last_version,last_synced_at,last_file_version,items) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,path) DO UPDATE SET "
                    "linked_by=excluded.linked_by, library_type=excluded.library_type, library_id=excluded.library_id, "
                    "library_name=excluded.library_name, collection_key=excluded.collection_key, "
                    "collection_name=excluded.collection_name, last_version=excluded.last_version, "
                    "last_synced_at=excluded.last_synced_at, last_file_version=excluded.last_file_version, "
                    "items=excluded.items, auto_sync=1, direction='pull', last_error=''",
                    (project_id, cleaned_path, user, library_type, library_id, lib_label,
                     collection_key.strip(), col_label, int(exported["version"]), now, written["version"], _mapping(exported)),
                )

        await asyncio.to_thread(_record_link)
        await asyncio.to_thread(projects.notify, project_id)
        return {
            "path": cleaned_path,
            "version": written["version"],
            "item_count": exported["item_count"],
            "last_version": exported["version"],
            "last_synced_at": now,
        }
    finally:
        _busy.discard((project_id, cleaned_path))


def _link_state(project_id: str, path: str, user: str) -> tuple[dict[str, Any], str, str]:
    """The link, the file's current version and, when a push may follow, its text."""
    con = db.connect()
    try:
        projects.require(con, project_id, user, edit=True, note=False)
        lnk = con.execute("SELECT * FROM zotero_links WHERE project_id=? AND path=?", (project_id, path)).fetchone()
        if not lnk:
            raise HTTPException(404, "This file is not linked to Zotero")
        f = con.execute("SELECT version FROM project_files WHERE project_id=? AND path=?", (project_id, path)).fetchone()
    finally:
        con.close()
    ver = f["version"] if f else ""
    pushing = lnk["direction"] == "both" and ver and ver != lnk["last_file_version"]
    return dict(lnk), ver, project_files.read(project_id, path).decode("utf-8", errors="replace") if pushing else ""


def _check_link(project_id: str, path: str, link: dict[str, Any], api_key: str, push: bool = False) -> None:
    """The link, its member's key and their editor rights are all still as loaded: checked before every write."""
    cols = ("linked_by", "library_type", "library_id", "collection_key", "last_synced_at")
    con = db.connect()
    try:
        now = con.execute(f"SELECT {','.join(cols)}, direction FROM zotero_links WHERE project_id=? AND path=?", (project_id, path)).fetchone()
        if not now or tuple(now)[:-1] != tuple(link[c] for c in cols) or (push and now["direction"] != "both"):
            raise HTTPException(409, "The Zotero link of this file changed meanwhile - sync again")
        acc = con.execute("SELECT api_key_enc FROM zotero_accounts WHERE username=?", (link["linked_by"],)).fetchone()
        if not acc or project_git.unseal(acc["api_key_enc"]) != api_key:
            raise HTTPException(409, f"{link['linked_by']} disconnected or replaced their Zotero key meanwhile - sync again")
        member = con.execute("SELECT 1 FROM projects WHERE id=? AND owner=? UNION SELECT 1 FROM project_members "
                             "WHERE project_id=? AND username=? AND role='editor'", (project_id, link["linked_by"], project_id, link["linked_by"])).fetchone()
        if not member:
            raise HTTPException(403, f"{link['linked_by']} can no longer edit this project - link the file again")
    finally:
        con.close()


def _save_link(project_id: str, path: str, user: str, link: dict[str, Any] | None = None, **cols: Any) -> None:
    """Update link columns after a successful step; a working sync also clears the error states.

    link: only if the row is still that link (a relink meanwhile keeps its own baseline)."""
    same = ("linked_by", "library_type", "library_id", "collection_key", "last_synced_at") if link else ()
    with db.tx() as con:
        sets = ", ".join(f"{k}=?" for k in cols)
        cond = "".join(f" AND {k}=?" for k in same)
        cur = con.execute(f"UPDATE zotero_links SET {sets}, last_error='' WHERE project_id=? AND path=?{cond}",
                          (*cols.values(), project_id, path, *(link[k] for k in same if link)))
        if cur.rowcount:
            con.execute("UPDATE zotero_accounts SET key_error='' WHERE username=?", (user,))


def _set_error(project_id: str, path: str, user: str, error: str, key_error: bool, link: dict[str, Any] | None, started: str) -> bool:
    """Record a failed sync on the link it ran for (not on one recreated meanwhile); True when members should repaint."""
    with db.tx() as con:
        if key_error:  # a key connected after this sync started is not the one Zotero refused
            con.execute("UPDATE zotero_accounts SET key_error=? WHERE username=? AND connected_at<?", (error, user, started))
        row = con.execute("SELECT last_error, last_synced_at, library_id, collection_key FROM zotero_links WHERE project_id=? AND path=?",
                          (project_id, path)).fetchone()
        if not row or row[0] == error or (link and tuple(row)[1:] != (link["last_synced_at"], link["library_id"], link["collection_key"])):
            return False
        con.execute("UPDATE zotero_links SET last_error=? WHERE project_id=? AND path=?", (error, project_id, path))
    return True


def _same_text(entry: dict[str, Any], biblatex: str) -> bool:
    """Same type and the same field values as written: only then is a vanished key plus a new one a pure rename."""
    other = zotero_bib.parse(biblatex)
    return bool(other) and other[0]["type"] == entry["type"] and zotero_bib.raw(other[0]) == zotero_bib.raw(entry)


def _title_year(entry: dict[str, Any]) -> tuple[str, str]:
    fields = zotero_bib.plain(entry)
    year = re.search(r"\d{4}", fields.get("date") or fields.get("year") or "")
    return re.sub(r"\W+", "", fields.get("title", "")).lower(), year.group(0) if year else ""


def _same_work(entry: dict[str, Any], biblatex: str) -> bool:
    """Same title and year as the Zotero item: the closest identity check two BibLaTeX texts allow."""
    other = zotero_bib.parse(biblatex)
    if not other:
        return False
    (ta, ya), (tb, yb) = _title_year(entry), _title_year(other[0])
    return ta == tb and (not ya or not yb or ya == yb)


def _creators(entry: dict[str, Any], keep: list[dict[str, Any]], types: set[str]) -> list[dict[str, Any]]:
    """Creators of the changed types from the entry, the others as Zotero has them."""
    fields = entry["fields"]
    new = [c for t in zotero_bib.CREATORS if t in types and t in fields for c in zotero_bib.names(fields[t], t)]
    return new + [c for c in keep if c.get("creatorType") not in types]


async def _push(project_id: str, path: str, user: str, link: dict[str, Any], text: str, version: str, api_key: str) -> int:
    """Write the local edits of a two-way linked file to Zotero; returns how many items changed there.

    Everything is checked before the first write: an edit Zotero cannot hold, or an item changed on both sides,
    stops the sync with a message instead of losing one side."""
    lt, lid, col = link["library_type"], link["library_id"], link["collection_key"]
    if not zotero_client.can_write(await asyncio.to_thread(_access, user), lt, lid):
        raise HTTPException(403, "Your Zotero API key has no write access to this library")
    def blocked(problems: list[str]) -> HTTPException:
        return HTTPException(409, {"code": "push_blocked", "message": "Not synced to Zotero: " + "; ".join(problems[:5]), "version": version})
    try:
        entries = [e for e in zotero_bib.parse(text, strict=True) if e["key"]]
    except ValueError as exc:  # read to the end of the file, the rest would look deleted
        raise blocked([f"the file has an unclosed entry near: {exc}"]) from exc
    local = {e["key"]: e for e in entries}
    if len(local) < len(entries):
        raise blocked(["a citation key is used twice in the file"])
    mapping: dict[str, dict[str, Any]] = json.loads(link["items"] or "{}")
    now = await zotero_client.export_biblatex(lt, lid, api_key, collection_key=col)
    by_item = {v["key"]: v for v in now["items"].values()}
    gone = {ck: m for ck, m in mapping.items() if ck not in local}
    problems: list[str] = []
    edits: list[tuple[str, dict[str, Any], dict[str, Any], set[str], dict[str, Any]]] = []  # citekey, mapping, entry, changed, base
    creates: list[dict[str, Any]] = []
    adopt: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
    for ck, e in local.items():
        m = mapping.get(ck)
        if m and zotero_bib.digest(e) == m["h"]:
            continue
        if not m:
            if ck in now["items"]:  # in Zotero but not mapped: created by a sync whose answer got lost, or added there meanwhile
                z = now["items"][ck]
                if not _same_work(e, z["biblatex"]):  # title and year: Zotero rewrites year as date
                    problems.append(f"@{ck} exists in Zotero as a different work")
                    continue
                adopt.append((ck, z, e))  # adopted only if it matches field by field: which side changed is unknown
                continue
            old = next((g for g, gm in gone.items() if gm["k"] in by_item and by_item[gm["k"]]["version"] == gm["v"] and _same_text(e, by_item[gm["k"]]["biblatex"])), None)
            if old:
                edits.append((ck, gone.pop(old), e, {"citationKey"}, e))
            else:
                creates.append(e)
            continue
        z = by_item.get(m["k"])
        if not z or z["version"] != m["v"]:
            problems.append(f"@{ck} was changed in Zotero too")
            continue
        base = zotero_bib.parse(z["biblatex"])[0]
        if base["type"] != e["type"]:
            problems.append(f"@{ck}: Zotero cannot change the entry type")
            continue
        a, b = zotero_bib.raw(base), zotero_bib.raw(e)
        if changed := {k for k in a.keys() | b.keys() if a.get(k) != b.get(k)}:
            edits.append((ck, m, e, changed, base))
    removes = []
    for ck, m in gone.items():
        if m["k"] not in by_item:
            continue  # removed in Zotero too
        if by_item[m["k"]]["version"] != m["v"]:
            problems.append(f"@{ck} was deleted here but changed in Zotero")
        elif not col:  # a missing entry may be a slip in the text: Zotero data is only deleted in Zotero
            problems.append(f"@{ck} was deleted here: delete it in Zotero")
        else:
            removes.append((ck, m))
    for ck, z, e in adopt:
        base = zotero_bib.parse(z["biblatex"])[0]
        template = await zotero_client.item_template(zotero_bib.TYPES.get(base["type"], "document"), api_key)
        (bz, bu), (ez, eu) = zotero_bib.to_zotero(base, template), zotero_bib.to_zotero(e, template)
        a, b = zotero_bib.raw(base), zotero_bib.raw(e)
        people = lambda x: _creators(x, [], set(zotero_bib.CREATORS))  # noqa: E731
        if base["type"] != e["type"] or bz != ez or people(base) != people(e) or any(a.get(n) != b.get(n) for n in {*bu, *eu}):
            problems.append(f"@{ck} differs from the Zotero entry with that key: edit it there or replace this file with Zotero")
        else:
            mapping[ck] = {"k": z["key"], "v": z["version"], "h": zotero_bib.digest(e)}
    if not (edits or creates or removes or problems):
        return 0

    current = await zotero_client.get_items(lt, lid, api_key, [m["k"] for _, m, _, _, _ in edits] + [m["k"] for _, m in removes])
    patches: list[tuple[str, dict[str, Any], dict[str, Any], dict[str, Any] | None]] = []  # citekey, mapping, fields, entry
    for ck, m, e, changed, base in edits:
        cur = current.get(m["k"])
        if not cur or cur["version"] != m["v"]:
            problems.append(f"@{ck} was changed in Zotero too")
            continue
        data = cur["data"]
        template = await zotero_client.item_template(str(data.get("itemType") or "document"), api_key)
        (was, was_unknown), (now_z, now_unknown) = zotero_bib.to_zotero(base, template), zotero_bib.to_zotero(e, template)
        fields = {k: now_z.get(k, "") for k in was.keys() | now_z.keys() if was.get(k, "") != now_z.get(k, "")}  # by Zotero field: aliases never clash
        unknown = sorted(({*was_unknown, *now_unknown} & changed) | (set(now_unknown) - set(was_unknown)))
        if unknown:
            problems.append(f"@{ck}: Zotero has no field for {', '.join(unknown)}")
        if types := changed & set(zotero_bib.CREATORS):
            new_creators = _creators(e, data.get("creators") or [], types)
            if new_creators != (data.get("creators") or []):
                fields["creators"] = new_creators
        if "citationKey" in changed:
            if "citationKey" not in template:
                problems.append(f"@{ck}: Zotero cannot store this citation key")
            fields["citationKey"] = ck
        if fields:
            patches.append((ck, m, fields, e))
    for ck, m in removes:
        cur = current.get(m["k"])
        if not cur or cur["version"] != m["v"]:
            problems.append(f"@{ck} was deleted here but changed in Zotero")
            continue
        cols = cur["data"].get("collections") or []
        patches.append((ck, m, {"collections": [c for c in cols if c != col]}, None))
    new_items = []
    for e in creates:
        if e["type"] not in zotero_bib.TYPES:
            problems.append(f"@{e['key']}: Zotero has no type for @{e['type']}")
            continue
        template = await zotero_client.item_template(zotero_bib.TYPES[e["type"]], api_key)
        fields, unknown = zotero_bib.to_zotero(e, template)
        if unknown:
            problems.append(f"@{e['key']}: Zotero has no field for {', '.join(unknown)}")
        item = {**template, **fields, "creators": _creators(e, [], set(zotero_bib.CREATORS)), "collections": [col] if col else []}
        if "citationKey" in template:
            item["citationKey"] = e["key"]
        new_items.append(item)
    if problems:
        raise blocked(problems)

    done = 0
    try:  # every finished write lands in the mapping: a later failure must not turn our own edits into conflicts
        for ck, m, fields, entry in patches:
            await asyncio.to_thread(_check_link, project_id, path, link, api_key, True)  # disconnect, unlink or removal stops the rest
            item_version = await zotero_client.patch_item(lt, lid, api_key, m["k"], m["v"], fields)
            mapping.pop(next((g for g, gm in mapping.items() if gm["k"] == m["k"]), ck), None)
            if entry is not None:
                mapping[ck] = {"k": m["k"], "v": item_version, "h": zotero_bib.digest(entry)}
            done += 1
        for i in range(0, len(creates), 50):
            await asyncio.to_thread(_check_link, project_id, path, link, api_key, True)
            made, refusal = await zotero_client.create_items(lt, lid, api_key, new_items[i:i + 50])
            for e, got in zip(creates[i:i + 50], made, strict=True):
                if got:
                    mapping[e["key"]] = {"k": got["key"], "v": got["version"], "h": zotero_bib.digest(e)}
                    done += 1
            if refusal:
                raise HTTPException(422, f"Zotero rejected a new entry: {refusal}")
    finally:
        if done:
            await asyncio.to_thread(_save_link, project_id, path, user, link, items=json.dumps(mapping))
    return done


async def _sync_once(project_id: str, path: str, user: str, link: dict[str, Any], cur_ver: str, text: str, *,
                     force: bool, background: bool, seen: str = "") -> dict[str, Any]:
    owner = link["linked_by"]  # a link always syncs with the key of the member who made it, whoever starts the sync
    uid, _, api_key = await asyncio.to_thread(_load_creds, owner)
    await asyncio.to_thread(_check_link, project_id, path, link, api_key)
    if link["library_type"] == "user" and link["library_id"] != uid:
        raise HTTPException(403, f"The Zotero account of {owner} changed - link the file again")
    if force and seen and seen != cur_ver:  # the user agreed to replace an older state of the file
        raise HTTPException(409, "The file changed again meanwhile - check it before replacing it with Zotero")
    modified = bool(cur_ver and link["last_file_version"] and cur_ver != link["last_file_version"])
    pushed = 0
    if modified and not force:
        if link["direction"] != "both":
            raise HTTPException(409, {"code": LOCAL_CHANGES, "version": cur_ver,
                                      "message": "This file was edited locally since the last Zotero sync. Overwrite with Zotero?"})
        pushed = await _push(project_id, path, owner, link, text, cur_ver, api_key)
    since = 0 if (force or modified or not cur_ver) else int(link["last_version"])
    exported = await zotero_client.export_biblatex(
        link["library_type"], link["library_id"], api_key, collection_key=link["collection_key"], since_version=since,
    )
    now = db.now_iso()
    if exported["unchanged"]:
        await asyncio.to_thread(_save_link, project_id, path, owner, link, last_synced_at=now)
        if not background or link["last_error"]:
            await asyncio.to_thread(projects.notify, project_id)
        return {"unchanged": True, "path": path, "version": cur_ver, "item_count": 0, "pushed": 0, "last_synced_at": now}

    payload = (_bib_header(link["library_name"], link["collection_name"], now) + exported["biblatex"]).encode("utf-8")
    if len(payload) > MAX_BIB_TXT:
        raise HTTPException(413, "Zotero BibLaTeX export exceeds the 2 MB .bib file limit")
    # The export took a network round trip: a save or rename meanwhile wins with a 409, never a silent overwrite.
    await asyncio.to_thread(_check_link, project_id, path, link, api_key)
    written = await asyncio.to_thread(project_files.write, project_id, path, payload, user, version_=cur_ver or None)
    await asyncio.to_thread(_save_link, project_id, path, owner, link, last_version=int(exported["version"]), last_synced_at=now,
                            last_file_version=written["version"], items=_mapping(exported))
    await asyncio.to_thread(projects.notify, project_id)
    return {"unchanged": False, "path": path, "version": written["version"], "item_count": exported["item_count"],
            "pushed": pushed, "last_synced_at": now}


async def _sync(project_id: str, path: str, user: str, *, force: bool = False, background: bool = False, seen: str = "") -> dict[str, Any]:
    if (project_id, path) in _busy:
        if background:
            return {"skipped": True}
        raise HTTPException(409, "A Zotero sync of this file is already running")
    _busy.add((project_id, path))
    owner, link, started = (user if background else ""), None, db.now_iso()  # the background sync runs as the linker
    try:
        link, cur_ver, text = await asyncio.to_thread(_link_state, project_id, path, user)
        owner = link["linked_by"]
        return await _sync_once(project_id, path, user, link, cur_ver, text, force=force, background=background, seen=seen)
    except HTTPException as exc:
        if not owner:
            raise  # the member starting it may not edit the project: not the file's state
        detail = exc.detail
        error = detail.get("code") if isinstance(detail, dict) and detail.get("code") == LOCAL_CHANGES else (
            str(detail.get("message")) if isinstance(detail, dict) else str(detail))
        if await asyncio.to_thread(_set_error, project_id, path, owner, error, isinstance(exc, zotero_client.KeyRejected), link, started):
            await asyncio.to_thread(projects.notify, project_id)
        raise
    finally:
        _busy.discard((project_id, path))


async def sync_link(project_id: str, user: str, *, path: str, force: bool = False, version: str = "") -> dict[str, Any]:
    return await _sync(project_id, _require_bib_path(path), user, force=force, seen=version)


def _auto_links() -> list[tuple[str, str, str]]:
    con = db.connect()
    try:
        return [(r[0], r[1], r[2]) for r in con.execute(
            "SELECT project_id, path, linked_by FROM zotero_links WHERE auto_sync=1 ORDER BY last_synced_at")]
    finally:
        con.close()


async def auto_sync_loop() -> None:
    """Every AUTO_SYNC_SECONDS: sync each auto-synced file with the key of the member who linked it."""
    while True:
        await asyncio.sleep(AUTO_SYNC_SECONDS)
        try:
            for project_id, path, user in await asyncio.to_thread(_auto_links):
                try:
                    await _sync(project_id, path, user, background=True)
                except HTTPException as exc:
                    if exc.status_code == 429:
                        break  # Zotero asks to back off: the rest waits for the next round
        except Exception:
            log.exception("zotero auto sync round failed")


def update_link(project_id: str, user: str, *, path: str, auto_sync: bool | None, direction: str | None) -> dict[str, bool]:
    cleaned_path = _require_bib_path(path)
    with db.tx() as con:
        projects.require(con, project_id, user, edit=True)
        lnk = con.execute("SELECT linked_by, library_type, library_id FROM zotero_links WHERE project_id=? AND path=?",
                          (project_id, cleaned_path)).fetchone()
        if not lnk:
            raise HTTPException(404, "This file is not linked to Zotero")
        if lnk["linked_by"] != user:  # the background sync uses the key of whoever linked the file
            raise HTTPException(403, f"Only {lnk['linked_by']} can change how this file syncs")
        acc = con.execute("SELECT access FROM zotero_accounts WHERE username=?", (user,)).fetchone()
        if direction == "both" and not zotero_client.can_write(json.loads(acc["access"] or "{}") if acc else {},
                                                               lnk["library_type"], lnk["library_id"]):
            raise HTTPException(403, "Your Zotero API key has no write access to this library")
        con.execute("UPDATE zotero_links SET auto_sync=COALESCE(?, auto_sync), direction=COALESCE(?, direction) "
                    "WHERE project_id=? AND path=?",
                    (None if auto_sync is None else int(auto_sync), direction, project_id, cleaned_path))
    projects.notify(project_id)
    return {"ok": True}


def unlink(project_id: str, user: str, *, path: str) -> dict[str, bool]:
    cleaned_path = _require_bib_path(path)
    with db.tx() as con:
        projects.require(con, project_id, user, edit=True)
        cur = con.execute("DELETE FROM zotero_links WHERE project_id=? AND path=?", (project_id, cleaned_path))
        if not cur.rowcount:
            raise HTTPException(404, "This file is not linked to Zotero")
    projects.notify(project_id)
    return {"ok": True}


async def search(user: str, *, query: str, library_type: str = "all", library_id: str = "",
                 collection_key: str = "", limit: int = 25) -> dict[str, Any]:
    q = query.strip()
    if not q:
        return {"items": []}
    uid, uname, api_key = await asyncio.to_thread(_load_creds, user)
    capped = max(1, min(limit, 50))

    if library_type == "all":
        groups = await zotero_client.list_groups(uid, api_key)
        targets: list[tuple[str, str, str]] = [("user", uid, uname or "My Library")]
        for g in groups[:10]:
            targets.append(("group", g["id"], g["name"]))
        sem = asyncio.Semaphore(4)

        async def _one(lt: str, lid: str, lname: str) -> list[dict[str, Any]]:
            async with sem:
                try:
                    rows = await zotero_client.search_items(lt, lid, api_key, q, limit=min(15, capped))
                except HTTPException as exc:
                    if exc.status_code in (403, 404):
                        return []
                    raise
                for r in rows:
                    r["library_name"] = lname
                return rows

        batches = await asyncio.gather(*(_one(lt, lid, lname) for lt, lid, lname in targets))
        merged = [item for batch in batches for item in batch]
        return {"items": merged[:capped]}

    if library_type == "user" and library_id != uid:
        raise HTTPException(403, "Cannot search another user's personal Zotero library")
    rows = await zotero_client.search_items(
        library_type, library_id, api_key, q, collection_key=collection_key, limit=capped
    )
    return {"items": rows}


async def item_biblatex(user: str, library_type: str, library_id: str, item_key: str) -> dict[str, str]:
    """One item as BibLaTeX for an editor that saves its own text (global .bib modules)."""
    uid, _, api_key = await asyncio.to_thread(_load_creds, user)
    if library_type == "user" and library_id != uid:
        raise HTTPException(403, "Cannot read another user's personal Zotero library")
    fetched = await zotero_client.get_item_biblatex(library_type, library_id, item_key, api_key)
    return {"key": fetched["citekey"], "biblatex": fetched["biblatex"]}


async def cite_into_project(project_id: str, user: str, *, library_type: str, library_id: str,
                            item_key: str, bib_path: str) -> dict[str, Any]:
    cleaned_path = _require_bib_path(bib_path)
    await asyncio.to_thread(_require_project_edit, project_id, user)
    uid, _, api_key = await asyncio.to_thread(_load_creds, user)
    if library_type == "user" and library_id != uid:
        raise HTTPException(403, "Cannot cite from another user's personal Zotero library")

    fetched = await zotero_client.get_item_biblatex(library_type, library_id, item_key, api_key)
    citekey = fetched["citekey"]
    entry_text = fetched["biblatex"]

    def _append() -> tuple[dict[str, Any], str | None]:
        backups: project_files.Backups = {}
        with project_files.lock(project_id):
            try:
                with db.tx() as con:
                    projects.require(con, project_id, user, edit=True)
                    row = con.execute(
                        "SELECT version FROM project_files WHERE project_id=? AND path=?",
                        (project_id, cleaned_path),
                    ).fetchone()
                    if row:
                        existing = project_files.read(project_id, cleaned_path).decode("utf-8", errors="replace")
                        same_key = next((e for e in zotero_bib.parse(existing) if e["key"] == citekey), None)
                        if same_key and not _same_work(same_key, entry_text):
                            raise HTTPException(409, f"@{citekey} in {cleaned_path} is a different work - rename one of the two citation keys first")
                        if same_key:
                            return {
                                "key": citekey,
                                "bib_path": cleaned_path,
                                "added": False,
                                "version": row["version"],
                            }, None
                        if con.execute("SELECT 1 FROM zotero_links WHERE project_id=? AND path=?", (project_id, cleaned_path)).fetchone():
                            raise HTTPException(409, "This .bib mirrors a Zotero library: add the item there, or cite into another .bib")
                        new_text = (existing.rstrip() + "\n\n" if existing.strip() else "") + entry_text + "\n"
                    else:
                        project_files.check_depth(cleaned_path)
                        new_text = entry_text + "\n"
                    data = new_text.encode("utf-8")
                    v = project_files.put(con, project_id, cleaned_path, data, backups)
                    owner = project_files.owner_of(con, project_id)
                    quota.check_quota(owner, 0, con)
            except Exception:
                project_files.undo(backups)
                raise
        return {
            "key": citekey,
            "bib_path": cleaned_path,
            "added": True,
            "version": v,
        }, owner

    result, owner = await asyncio.to_thread(_append)
    if owner is not None:
        quota.invalidate_quota_cache(owner)
        await asyncio.to_thread(projects.notify, project_id)
    return result
