"""Tests for Zotero Web API v3 integration: auth, libraries, project .bib sync, lifecycle, and cite import."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest
from conftest import login, make_doc, project_of, put_file, register_user

from backend import db
from backend.services import project_files, zotero_client


@dataclass
class _MockZotero:
    """In-memory mock of Zotero Web API v3 endpoints."""

    keys: dict[str, dict[str, Any]] = field(default_factory=lambda: {
        "alice-key": {
            "userID": 1001,
            "username": "alice_zot",
            "access": {"user": {"library": True}, "groups": {"all": {"library": True}}},
        },
        "bob-key": {
            "userID": 2002,
            "username": "bob_zot",
            "access": {"user": {"library": True}, "groups": {"all": {"library": True}}},
        },
        "noread-key": {
            "userID": 3003,
            "username": "noread",
            "access": {"user": {"library": False}, "groups": {}},
        },
    })
    groups: dict[str, list[dict[str, Any]]] = field(default_factory=lambda: {
        "1001": [{"id": 500, "data": {"name": "Lab Group", "type": "Private"}, "meta": {"numItems": 2}}],
        "2002": [{"id": 500, "data": {"name": "Lab Group", "type": "Private"}, "meta": {"numItems": 2}}],
    })
    collections: dict[str, list[dict[str, Any]]] = field(default_factory=lambda: {
        "user:1001": [
            {"key": "COLROOT1", "data": {"name": "Thesis", "parentCollection": False}, "meta": {"numItems": 2}},
            {"key": "COLSUB01", "data": {"name": "Chapter 1", "parentCollection": "COLROOT1"}, "meta": {"numItems": 1}},
        ],
        "group:500": [
            {"key": "GRPCOL01", "data": {"name": "Shared Papers", "parentCollection": False}, "meta": {"numItems": 1}},
        ],
    })
    bib_pages: dict[str, list[str]] = field(default_factory=lambda: {
        "user:1001:": [
            "@article{knuth1984,\n  title = {Literate Programming},\n  author = {Knuth, Donald E.},\n  year = {1984}\n}\n",
        ],
        "user:1001:COLROOT1": [
            "@book{lamport1994,\n  title = {LaTeX},\n  author = {Lamport, Leslie},\n  year = {1994}\n}\n",
            "@article{turing1936,\n  title = {On Computable Numbers},\n  author = {Turing, Alan},\n  year = {1936}\n}\n",
        ],
        "group:500:GRPCOL01": [
            "@inproceedings{vaswani2017,\n  title = {Attention Is All You Need},\n  author = {Vaswani, Ashish},\n  year = {2017}\n}\n",
        ],
    })
    versions: dict[str, int] = field(default_factory=lambda: {
        "user:1001:": 10,
        "user:1001:COLROOT1": 12,
        "group:500:GRPCOL01": 42,
    })
    search_rows: dict[str, list[dict[str, Any]]] = field(default_factory=lambda: {
        "user:1001": [
            {
                "key": "ITEM0001",
                "data": {"itemType": "journalArticle", "title": "Literate Programming", "date": "1984-05"},
                "meta": {"creatorSummary": "Knuth", "parsedDate": "1984-05"},
                "biblatex": "@article{knuth1984,\n  title = {Literate Programming},\n  author = {Knuth, Donald E.},\n  year = {1984}\n}",
            },
            {
                "key": "ATT00001",
                "data": {"itemType": "attachment", "title": "PDF attachment"},
                "meta": {},
            },
        ],
        "group:500": [
            {
                "key": "ITEM0002",
                "data": {"itemType": "conferencePaper", "title": "Attention Is All You Need", "date": "2017"},
                "meta": {"creatorSummary": "Vaswani et al.", "parsedDate": "2017"},
                "biblatex": "@inproceedings{vaswani2017,\n  title = {Attention Is All You Need},\n  author = {Vaswani, Ashish},\n  year = {2017}\n}",
            },
        ],
    })
    item_bib: dict[str, str] = field(default_factory=lambda: {
        "user:1001:ITEM0001": "@article{knuth1984,\n  title = {Literate Programming},\n  author = {Knuth, Donald E.},\n  year = {1984}\n}",
        "group:500:ITEM0002": "@inproceedings{vaswani2017,\n  title = {Attention Is All You Need},\n  author = {Vaswani, Ashish},\n  year = {2017}\n}",
    })
    seen_since_headers: list[str] = field(default_factory=list)

    def build_transport(self) -> httpx.MockTransport:
        def handler(req: httpx.Request) -> httpx.Response:
            api_key = req.headers.get("Zotero-API-Key", "")
            key_info = self.keys.get(api_key)
            if not key_info:
                return httpx.Response(401, text="Invalid key")

            path = req.url.path
            params = dict(req.url.params)

            if path == "/keys/current":
                return httpx.Response(200, json=key_info)

            parts = [p for p in path.split("/") if p]
            if len(parts) == 3 and parts[0] == "users" and parts[2] == "groups":
                rows = self.groups.get(parts[1], [])
                return httpx.Response(200, json=rows, headers={"Total-Results": str(len(rows))})

            if len(parts) == 3 and parts[0] in ("users", "groups") and parts[2] == "collections":
                lt = "user" if parts[0] == "users" else "group"
                rows = self.collections.get(f"{lt}:{parts[1]}", [])
                return httpx.Response(200, json=rows, headers={"Total-Results": str(len(rows))})

            # Single item BibLaTeX: /{users|groups}/{id}/items/{item_key}
            if len(parts) == 4 and parts[0] in ("users", "groups") and parts[2] == "items" and parts[3] != "top":
                lt = "user" if parts[0] == "users" else "group"
                bib = self.item_bib.get(f"{lt}:{parts[1]}:{parts[3]}")
                if bib is None:
                    return httpx.Response(404, text="Not found")
                return httpx.Response(200, text=bib)

            # Items export or search
            if parts and parts[-2:] == ["items", "top"]:
                lt = "user" if parts[0] == "users" else "group"
                lid = parts[1]
                col = parts[3] if len(parts) == 6 and parts[2] == "collections" else ""
                if params.get("format") == "json":
                    q = params.get("q", "").lower()
                    rows = [
                        r for r in self.search_rows.get(f"{lt}:{lid}", [])
                        if not q or q in str(r.get("data", {}).get("title", "")).lower()
                        or q in str(r.get("meta", {}).get("creatorSummary", "")).lower()
                    ]
                    return httpx.Response(200, json=rows)

                key = f"{lt}:{lid}:{col}"
                if key not in self.bib_pages:
                    return httpx.Response(404, text="Not found")
                ver = self.versions.get(key, 1)
                since = req.headers.get("If-Modified-Since-Version", "")
                if since:
                    self.seen_since_headers.append(since)
                    if int(since) >= ver:
                        return httpx.Response(304, headers={"Last-Modified-Version": str(ver)})
                pages = self.bib_pages[key]
                start = int(params.get("start", "0"))
                limit = int(params.get("limit", "100"))
                page_idx = start // max(limit, 1)
                chunk = pages[page_idx] if page_idx < len(pages) else ""
                total = len(pages) * limit if len(pages) > 1 else 1
                return httpx.Response(
                    200,
                    text=chunk,
                    headers={"Last-Modified-Version": str(ver), "Total-Results": str(total)},
                )

            return httpx.Response(404, text=f"Unhandled path {path}")

        return httpx.MockTransport(handler)


@pytest.fixture()
def mock_zotero(monkeypatch) -> _MockZotero:
    mz = _MockZotero()
    transport = mz.build_transport()

    def _fake_client(api_key: str) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=zotero_client.API_BASE,
            headers={
                "Zotero-API-Version": "3",
                "Zotero-API-Key": api_key,
                "User-Agent": "typst-editor",
            },
            transport=transport,
        )

    monkeypatch.setattr(zotero_client, "_http_client", _fake_client)
    return mz


def test_connect_encrypts_key_and_disconnect_keeps_files(c, mock_zotero):
    register_user(c, "alice")
    assert c.get("/api/zotero/status").json()["connected"] is False

    assert c.post("/api/zotero/connect", json={"api_key": "bad-key"}).status_code == 401
    assert c.post("/api/zotero/connect", json={"api_key": "noread-key"}).status_code == 403

    r = c.post("/api/zotero/connect", json={"api_key": "alice-key"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["connected"] is True
    assert body["zotero_user_id"] == "1001"
    assert body["zotero_username"] == "alice_zot"
    assert "api_key" not in body

    # Secret is encrypted in SQLite, never stored in plaintext.
    con = db.connect()
    try:
        row = con.execute("SELECT api_key_enc FROM zotero_accounts WHERE username='alice'").fetchone()
    finally:
        con.close()
    assert row is not None
    assert "alice-key" not in row["api_key_enc"]

    st = c.get("/api/zotero/status").json()
    assert st["connected"] is True
    assert "alice-key" not in str(st)

    did = make_doc(c, "Paper", "= Intro")
    pid = project_of(c, did)
    lr = c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "refs.bib",
        "library_type": "user",
        "library_id": "1001",
    })
    assert lr.status_code == 200, lr.text

    assert c.delete("/api/zotero/disconnect").status_code == 200
    assert c.get("/api/zotero/status").json()["connected"] is False
    # Project .bib file remains intact after disconnecting Zotero.
    assert c.get(f"/api/projects/{pid}/files/refs.bib").status_code == 200


def test_libraries_and_collections(c, mock_zotero):
    register_user(c, "alice")
    assert c.get("/api/zotero/libraries").status_code == 400
    assert c.post("/api/zotero/connect", json={"api_key": "alice-key"}).status_code == 200

    libs = c.get("/api/zotero/libraries").json()["libraries"]
    assert [(x["type"], x["id"], x["name"]) for x in libs] == [
        ("user", "1001", "alice_zot"),
        ("group", "500", "Lab Group"),
    ]

    cols = c.get("/api/zotero/libraries/user/1001/collections").json()["collections"]
    assert cols[0] == {"key": "COLROOT1", "name": "Thesis", "parent_key": "", "num_items": 2}
    assert cols[1]["parent_key"] == "COLROOT1"

    # Cannot browse another user's personal library ID.
    assert c.get("/api/zotero/libraries/user/2002/collections").status_code == 403


def test_link_sync_304_conflict_and_pagination(c, mock_zotero):
    register_user(c, "alice")
    assert c.post("/api/zotero/connect", json={"api_key": "alice-key"}).status_code == 200
    did = make_doc(c, "Thesis", "= Intro")
    pid = project_of(c, did)

    # Non-.bib target rejected.
    bad = c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "refs.typ", "library_type": "user", "library_id": "1001",
    })
    assert bad.status_code == 400

    # Paginated collection import (2 pages -> 2 entries).
    res = c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "bib/thesis.bib",
        "library_type": "user",
        "library_id": "1001",
        "library_name": "My Library",
        "collection_key": "COLROOT1",
        "collection_name": "Thesis",
    })
    assert res.status_code == 200, res.text
    info = res.json()
    assert info["path"] == "bib/thesis.bib"
    assert info["item_count"] == 2
    assert info["last_version"] == 12

    content = c.get(f"/api/projects/{pid}/files/bib/thesis.bib").text
    assert "% Synced from Zotero (My Library / Thesis)" in content
    assert "@book{lamport1994" in content
    assert "@article{turing1936" in content

    # Project payload includes zotero metadata on the file entry.
    proj = c.get(f"/api/projects/{pid}").json()
    bib_meta = next(f for f in proj["files"] if f["path"] == "bib/thesis.bib")
    assert bib_meta["zotero"]["collection_key"] == "COLROOT1"
    assert bib_meta["zotero"]["linked_by"] == "alice"

    # Re-linking without overwrite returns 409.
    dup = c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "bib/thesis.bib", "library_type": "user", "library_id": "1001", "collection_key": "COLROOT1",
    })
    assert dup.status_code == 409

    # Immediate sync sends If-Modified-Since-Version and gets 304 unchanged.
    s1 = c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "bib/thesis.bib"})
    assert s1.status_code == 200, s1.text
    assert s1.json()["unchanged"] is True
    assert "12" in mock_zotero.seen_since_headers

    # Upstream update is pulled cleanly.
    mock_zotero.versions["user:1001:COLROOT1"] = 15
    mock_zotero.bib_pages["user:1001:COLROOT1"] = [
        "@book{lamport1994,\n  title = {LaTeX 2e},\n  year = {1994}\n}\n",
    ]
    s2 = c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "bib/thesis.bib"})
    assert s2.status_code == 200, s2.text
    assert s2.json()["unchanged"] is False
    assert s2.json()["item_count"] == 1
    assert "LaTeX 2e" in c.get(f"/api/projects/{pid}/files/bib/thesis.bib").text

    # Local edit triggers 409 local_changes guard unless force=True.
    assert put_file(c, pid, "bib/thesis.bib", b"@misc{local, title={Edited}}\n", force=True).status_code == 200
    s3 = c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "bib/thesis.bib", "force": False})
    assert s3.status_code == 409
    assert s3.json()["detail"]["code"] == "local_changes"

    s4 = c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "bib/thesis.bib", "force": True})
    assert s4.status_code == 200, s4.text
    assert "LaTeX 2e" in c.get(f"/api/projects/{pid}/files/bib/thesis.bib").text

    # Unlink removes metadata but leaves the .bib file.
    assert c.delete(f"/api/projects/{pid}/zotero/link", params={"path": "bib/thesis.bib"}).status_code == 200
    assert c.get(f"/api/projects/{pid}/zotero/links").json()["links"] == []
    assert c.get(f"/api/projects/{pid}/files/bib/thesis.bib").status_code == 200


def test_sync_never_overwrites_a_save_during_the_export(c, mock_zotero, monkeypatch):
    register_user(c, "alice")
    assert c.post("/api/zotero/connect", json={"api_key": "alice-key"}).status_code == 200
    pid = project_of(c, make_doc(c, "Race", "= Intro"))
    assert c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "refs.bib", "library_type": "user", "library_id": "1001", "collection_key": "COLROOT1",
    }).status_code == 200
    mock_zotero.versions["user:1001:COLROOT1"] = 15
    export = zotero_client.export_biblatex

    async def save_meanwhile(*args, **kwargs):
        result = await export(*args, **kwargs)
        project_files.write(pid, "refs.bib", b"@misc{mine, title={Typed meanwhile}}\n", "alice", force=True)
        return result

    monkeypatch.setattr(zotero_client, "export_biblatex", save_meanwhile)
    assert c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "refs.bib"}).status_code == 409
    assert "Typed meanwhile" in c.get(f"/api/projects/{pid}/files/refs.bib").text


def test_collaborator_permissions_and_group_sync(c, mock_zotero):
    register_user(c, "alice")
    did = make_doc(c, "Shared Paper", "= Intro")
    pid = project_of(c, did)
    assert c.post("/api/zotero/connect", json={"api_key": "alice-key"}).status_code == 200

    # Alice links both her personal library and a shared group collection.
    assert c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "personal.bib", "library_type": "user", "library_id": "1001",
    }).status_code == 200
    assert c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "group.bib", "library_type": "group", "library_id": "500", "collection_key": "GRPCOL01",
    }).status_code == 200

    register_user(c, "bob")
    register_user(c, "carol")
    login(c, "alice")
    assert c.post(f"/api/projects/{pid}/members", json={"username": "bob", "role": "editor"}).status_code == 200
    assert c.post(f"/api/projects/{pid}/members", json={"username": "carol", "role": "reviewer"}).status_code == 200

    # Reviewer cannot sync, link, unlink, or cite.
    login(c, "carol")
    assert c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "group.bib"}).status_code == 403
    assert c.delete(f"/api/projects/{pid}/zotero/link", params={"path": "group.bib"}).status_code == 403
    assert c.post(f"/api/projects/{pid}/zotero/cite", json={
        "library_type": "group", "library_id": "500", "item_key": "ITEM0002", "bib_path": "group.bib",
    }).status_code == 403

    # Editor Bob connects his own Zotero account: CAN sync group library, CANNOT sync Alice's personal library.
    login(c, "bob")
    assert c.post("/api/zotero/connect", json={"api_key": "bob-key"}).status_code == 200
    assert c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "personal.bib"}).status_code == 403

    mock_zotero.versions["group:500:GRPCOL01"] = 43
    gs = c.post(f"/api/projects/{pid}/zotero/sync", json={"path": "group.bib"})
    assert gs.status_code == 200, gs.text
    assert gs.json()["unchanged"] is False


def test_file_folder_and_user_rename_lifecycle(c, mock_zotero):
    register_user(c, "alice")
    assert c.post("/api/zotero/connect", json={"api_key": "alice-key"}).status_code == 200
    did = make_doc(c, "Lifecycle", "= Intro")
    pid = project_of(c, did)

    r = c.post(f"/api/projects/{pid}/zotero/link", json={
        "path": "lit/refs.bib", "library_type": "user", "library_id": "1001",
    })
    assert r.status_code == 200
    ver = r.json()["version"]

    # File rename carries zotero_links along.
    mv = c.post(f"/api/projects/{pid}/files-move", json={
        "path": "lit/refs.bib", "target": "lit/main.bib", "version": ver, "fix_refs": True,
    })
    assert mv.status_code == 200, mv.text
    links = c.get(f"/api/projects/{pid}/zotero/links").json()["links"]
    assert [x["path"] for x in links] == ["lit/main.bib"]

    # Folder rename carries zotero_links along.
    fmv = c.post(f"/api/projects/{pid}/folders/rename", json={"path": "lit", "target": "sources", "fix_refs": True})
    assert fmv.status_code == 200, fmv.text
    links = c.get(f"/api/projects/{pid}/zotero/links").json()["links"]
    assert [x["path"] for x in links] == ["sources/main.bib"]

    # User rename preserves zotero_accounts and zotero_links.
    rn = c.post("/api/me/name", json={"name": "alice2", "password": "pass1234"})
    assert rn.status_code == 200, rn.text
    assert c.get("/api/zotero/status").json()["connected"] is True
    links = c.get(f"/api/projects/{pid}/zotero/links").json()["links"]
    assert links[0]["linked_by"] == "alice2"

    # Deleting the .bib file removes its zotero_links row.
    cur_ver = c.get(f"/api/projects/{pid}/files/sources/main.bib").headers["X-File-Version"]
    assert c.delete(f"/api/projects/{pid}/files/sources/main.bib", params={"version": cur_ver}).status_code == 200
    assert c.get(f"/api/projects/{pid}/zotero/links").json()["links"] == []


def test_search_and_cite_deduplication(c, mock_zotero):
    register_user(c, "alice")
    assert c.post("/api/zotero/connect", json={"api_key": "alice-key"}).status_code == 200
    did = make_doc(c, "Draft", "= Intro")
    pid = project_of(c, did)

    # Search across all libraries merges personal + group and excludes attachments.
    sr = c.get("/api/zotero/search", params={"q": "a", "library_type": "all"})
    assert sr.status_code == 200, sr.text
    items = sr.json()["items"]
    keys = {i["item_key"] for i in items}
    assert keys == {"ITEM0001", "ITEM0002"}
    assert "ATT00001" not in keys

    # First cite creates references.bib and adds entry.
    c1 = c.post(f"/api/projects/{pid}/zotero/cite", json={
        "library_type": "user", "library_id": "1001", "item_key": "ITEM0001", "bib_path": "references.bib",
    })
    assert c1.status_code == 200, c1.text
    assert c1.json()["key"] == "knuth1984"
    assert c1.json()["added"] is True

    # Citing the same item again deduplicates without duplicating the entry.
    c2 = c.post(f"/api/projects/{pid}/zotero/cite", json={
        "library_type": "user", "library_id": "1001", "item_key": "ITEM0001", "bib_path": "references.bib",
    })
    assert c2.status_code == 200, c2.text
    assert c2.json()["key"] == "knuth1984"
    assert c2.json()["added"] is False

    # Citing a second item from a group library appends cleanly.
    c3 = c.post(f"/api/projects/{pid}/zotero/cite", json={
        "library_type": "group", "library_id": "500", "item_key": "ITEM0002", "bib_path": "references.bib",
    })
    assert c3.status_code == 200, c3.text
    assert c3.json()["key"] == "vaswani2017"
    assert c3.json()["added"] is True

    bib_text = c.get(f"/api/projects/{pid}/files/references.bib").text
    assert bib_text.count("@article{knuth1984") == 1
    assert bib_text.count("@inproceedings{vaswani2017") == 1


def test_item_biblatex_for_global_modules(c, mock_zotero):
    register_user(c, "alice")
    assert c.get("/api/zotero/items/user/1001/ITEM0001").status_code == 400
    assert c.post("/api/zotero/connect", json={"api_key": "alice-key"}).status_code == 200

    r = c.get("/api/zotero/items/user/1001/ITEM0001")
    assert r.status_code == 200, r.text
    assert r.json()["key"] == "knuth1984"
    assert r.json()["biblatex"].startswith("@article{knuth1984")
    assert c.get("/api/zotero/items/group/500/ITEM0002").json()["key"] == "vaswani2017"
    assert c.get("/api/zotero/items/user/9999/ITEM0001").status_code == 403


def test_large_bib_file_limit_exceeds_default_text_cap(c):
    register_user(c, "alice")
    did = make_doc(c, "BigBib", "= Intro")
    pid = project_of(c, did)

    payload_300kb = b"@misc{k, title={" + (b"a" * 300_000) + b"}}\n"
    assert put_file(c, pid, "large.bib", payload_300kb).status_code == 200
    assert put_file(c, pid, "large.typ", b"a" * 300_000).status_code == 413
