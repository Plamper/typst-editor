"""Zotero account credentials, library browsing, project .bib syncing, and citation import."""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import HTTPException

from backend import db
from backend.constants import MAX_BIB_TXT
from backend.services import project_files, project_git, projects, quota, zotero_client

log = logging.getLogger("typst.zotero")


def get_status(user: str) -> dict[str, Any]:
    con = db.connect()
    try:
        row = con.execute(
            "SELECT zotero_user_id, zotero_username, connected_at FROM zotero_accounts WHERE username=?",
            (user,),
        ).fetchone()
    finally:
        con.close()
    if not row:
        return {"connected": False, "zotero_user_id": "", "zotero_username": "", "connected_at": ""}
    return {
        "connected": True,
        "zotero_user_id": row["zotero_user_id"],
        "zotero_username": row["zotero_username"],
        "connected_at": row["connected_at"],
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
        raise HTTPException(401, "Stored Zotero API key could not be read - please reconnect in Settings")
    return row["zotero_user_id"], row["zotero_username"], api_key


async def connect(user: str, api_key: str) -> dict[str, Any]:
    info = await zotero_client.verify_key(api_key)
    sealed = project_git.seal(api_key.strip())
    now = db.now_iso()

    def _save() -> None:
        with db.tx() as con:
            con.execute(
                "INSERT INTO zotero_accounts(username,zotero_user_id,zotero_username,api_key_enc,connected_at) "
                "VALUES (?,?,?,?,?) ON CONFLICT(username) DO UPDATE SET "
                "zotero_user_id=excluded.zotero_user_id, zotero_username=excluded.zotero_username, "
                "api_key_enc=excluded.api_key_enc, connected_at=excluded.connected_at",
                (user, info["user_id"], info["username"], sealed, now),
            )

    await asyncio.to_thread(_save)
    return {
        "connected": True,
        "zotero_user_id": info["user_id"],
        "zotero_username": info["username"],
        "connected_at": now,
    }


def disconnect(user: str) -> dict[str, bool]:
    with db.tx() as con:
        con.execute("DELETE FROM zotero_accounts WHERE username=?", (user,))
    return {"ok": True}


async def list_libraries(user: str) -> dict[str, Any]:
    uid, uname, api_key = await asyncio.to_thread(_load_creds, user)
    groups = await zotero_client.list_groups(uid, api_key)
    libraries: list[dict[str, Any]] = [{
        "type": "user",
        "id": uid,
        "name": uname or "My Library",
        "num_items": 0,
    }]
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


def list_project_links(project_id: str, user: str) -> list[dict[str, Any]]:
    con = db.connect()
    try:
        allowed = project_files.visible(con, project_id, user)
        rows = con.execute(
            "SELECT path,linked_by,library_type,library_id,library_name,collection_key,collection_name,"
            "last_version,last_synced_at,last_file_version FROM zotero_links WHERE project_id=? ORDER BY path",
            (project_id,),
        ).fetchall()
        return [dict(r) for r in rows if allowed is None or r["path"] in allowed]
    finally:
        con.close()


def _bib_header(library_name: str, collection_name: str, now: str) -> str:
    label = f"{library_name} / {collection_name}" if collection_name else library_name
    safe_label = label.replace("\r", " ").replace("\n", " ").strip()
    return f"% Synced from Zotero ({safe_label}) on {now[:19]}Z\n\n" if safe_label else f"% Synced from Zotero on {now[:19]}Z\n\n"


def _require_bib_path(path: str) -> str:
    cleaned = project_files.clean(path, new=False)
    if not cleaned.lower().endswith(".bib"):
        raise HTTPException(400, "Zotero sync targets must end with .bib")
    return cleaned


def _require_project_edit(project_id: str, user: str) -> None:
    con = db.connect()
    try:
        projects.require(con, project_id, user, edit=True)
    finally:
        con.close()


async def link_and_sync(project_id: str, user: str, *, path: str, library_type: str, library_id: str,
                        library_name: str = "", collection_key: str = "", collection_name: str = "",
                        overwrite: bool = False) -> dict[str, Any]:
    cleaned_path = _require_bib_path(path)
    await asyncio.to_thread(_require_project_edit, project_id, user)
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

    written = await asyncio.to_thread(project_files.write, project_id, cleaned_path, payload, user, force=overwrite)

    def _record_link() -> None:
        with db.tx() as con:
            con.execute(
                "INSERT INTO zotero_links(project_id,path,linked_by,library_type,library_id,library_name,"
                "collection_key,collection_name,last_version,last_synced_at,last_file_version) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,path) DO UPDATE SET "
                "linked_by=excluded.linked_by, library_type=excluded.library_type, library_id=excluded.library_id, "
                "library_name=excluded.library_name, collection_key=excluded.collection_key, "
                "collection_name=excluded.collection_name, last_version=excluded.last_version, "
                "last_synced_at=excluded.last_synced_at, last_file_version=excluded.last_file_version",
                (project_id, cleaned_path, user, library_type, library_id, lib_label,
                 collection_key.strip(), col_label, int(exported["version"]), now, written["version"]),
            )

    await asyncio.to_thread(_record_link)
    await asyncio.to_thread(projects.notify, project_id)
    return {
        "path": cleaned_path,
        "version": written["version"],
        "item_count": exported["item_count"],
        "last_version": exported["version"],
        "last_synced_at": now,
        "truncated": exported["truncated"],
    }


async def sync_link(project_id: str, user: str, *, path: str, force: bool = False) -> dict[str, Any]:
    cleaned_path = _require_bib_path(path)

    def _load_link() -> tuple[dict[str, Any], str]:
        con = db.connect()
        try:
            projects.require(con, project_id, user, edit=True)
            lnk = con.execute(
                "SELECT * FROM zotero_links WHERE project_id=? AND path=?",
                (project_id, cleaned_path),
            ).fetchone()
            if not lnk:
                raise HTTPException(404, "This file is not linked to Zotero")
            f = con.execute(
                "SELECT version FROM project_files WHERE project_id=? AND path=?",
                (project_id, cleaned_path),
            ).fetchone()
            return dict(lnk), (f["version"] if f else "")
        finally:
            con.close()

    link, cur_file_ver = await asyncio.to_thread(_load_link)
    uid, _, api_key = await asyncio.to_thread(_load_creds, user)
    if link["library_type"] == "user" and link["library_id"] != uid:
        raise HTTPException(403, f"Only {link['linked_by']} can sync their personal Zotero library")

    locally_modified = bool(cur_file_ver and link["last_file_version"] and cur_file_ver != link["last_file_version"])
    if locally_modified and not force:
        raise HTTPException(
            409,
            {
                "code": "local_changes",
                "message": "This file was edited locally since the last Zotero sync. Overwrite with Zotero?",
            },
        )

    since = int(link["last_version"]) if (cur_file_ver and not locally_modified) else 0
    exported = await zotero_client.export_biblatex(
        link["library_type"],
        link["library_id"],
        api_key,
        collection_key=link["collection_key"],
        since_version=since,
    )
    now = db.now_iso()
    if exported["unchanged"]:
        def _touch() -> None:
            with db.tx() as con:
                con.execute(
                    "UPDATE zotero_links SET last_synced_at=? WHERE project_id=? AND path=?",
                    (now, project_id, cleaned_path),
                )
        await asyncio.to_thread(_touch)
        await asyncio.to_thread(projects.notify, project_id)
        return {
            "unchanged": True,
            "path": cleaned_path,
            "version": cur_file_ver,
            "item_count": 0,
            "last_synced_at": now,
            "truncated": False,
        }

    payload = (_bib_header(link["library_name"], link["collection_name"], now) + exported["biblatex"]).encode("utf-8")
    if len(payload) > MAX_BIB_TXT:
        raise HTTPException(413, "Zotero BibLaTeX export exceeds the 2 MB .bib file limit")
    # The export took a network round trip: a save or rename meanwhile wins with a 409, never a silent overwrite.
    written = await asyncio.to_thread(project_files.write, project_id, cleaned_path, payload, user, version_=cur_file_ver or None)

    def _update() -> None:
        with db.tx() as con:
            con.execute(
                "UPDATE zotero_links SET last_version=?, last_synced_at=?, last_file_version=? "
                "WHERE project_id=? AND path=?",
                (int(exported["version"]), now, written["version"], project_id, cleaned_path),
            )

    await asyncio.to_thread(_update)
    await asyncio.to_thread(projects.notify, project_id)
    return {
        "unchanged": False,
        "path": cleaned_path,
        "version": written["version"],
        "item_count": exported["item_count"],
        "last_synced_at": now,
        "truncated": exported["truncated"],
    }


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
                        existing_keys = set(zotero_client.BIB_KEY_RE.findall(existing))
                        if citekey in existing_keys:
                            return {
                                "key": citekey,
                                "bib_path": cleaned_path,
                                "added": False,
                                "version": row["version"],
                            }, None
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
