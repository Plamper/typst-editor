"""Async HTTP client for the Zotero Web API v3."""
from __future__ import annotations

import logging
import re
from typing import Any

import httpx
from fastapi import HTTPException

from backend.constants import MAX_BIB_TXT

log = logging.getLogger("typst.zotero")

API_BASE = "https://api.zotero.org"
PAGE_LIMIT = 100
MAX_EXPORT_ITEMS = 2000
MAX_GROUPS = 500
MAX_COLLECTIONS = 1000
_KEY_RE = re.compile(r"^[A-Za-z0-9]{4,32}$")
_YEAR_RE = re.compile(r"\b(\d{4})\b")
BIB_KEY_RE = re.compile(r"@(?!comment\b|string\b|preamble\b)[A-Za-z]+\s*[{(]\s*([^,\s}]+)", re.IGNORECASE)


def _http_client(api_key: str) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=API_BASE,
        headers={
            "Zotero-API-Version": "3",
            "Zotero-API-Key": api_key,
            "User-Agent": "typst-editor",
        },
        timeout=20.0,
        follow_redirects=False,
    )


def _prefix(library_type: str, library_id: str) -> str:
    if library_type not in ("user", "group"):
        raise HTTPException(400, "Invalid Zotero library type")
    if not library_id or not library_id.isdigit() or len(library_id) > 20:
        raise HTTPException(400, "Invalid Zotero library ID")
    return f"/{'users' if library_type == 'user' else 'groups'}/{library_id}"


def _clean_key(key: str, what: str) -> str:
    k = key.strip()
    if not _KEY_RE.fullmatch(k):
        raise HTTPException(400, f"Invalid Zotero {what} key")
    return k


def _raise_upstream(resp: httpx.Response, context: str) -> None:
    code = resp.status_code
    if code == 401:
        raise HTTPException(401, "Zotero API key is invalid or revoked")
    if code == 403:
        raise HTTPException(403, f"Zotero API key lacks permission to access {context}")
    if code == 404:
        raise HTTPException(404, f"Zotero {context} not found")
    if code == 429:
        retry = resp.headers.get("Retry-After") or resp.headers.get("Backoff")
        headers = {"Retry-After": retry} if retry and retry.isdigit() else None
        raise HTTPException(429, "Zotero rate limit reached - try again shortly", headers=headers)
    if code >= 500:
        raise HTTPException(502, "Zotero service is temporarily unavailable")
    if code >= 400:
        raise HTTPException(502, f"Zotero API error ({code})")


async def _get(client: httpx.AsyncClient, path: str, *, params: dict[str, Any] | None = None,
               headers: dict[str, str] | None = None, context: str, allow_304: bool = False) -> httpx.Response:
    try:
        resp = await client.get(path, params=params, headers=headers)
    except httpx.TimeoutException as exc:
        log.warning("zotero timeout (%s): %s", context, exc)
        raise HTTPException(504, "Zotero timed out - try again") from exc
    except httpx.HTTPError as exc:
        log.warning("zotero request failed (%s): %s", context, exc)
        raise HTTPException(502, "Could not reach Zotero") from exc
    if allow_304 and resp.status_code == 304:
        return resp
    if resp.status_code >= 400:
        _raise_upstream(resp, context)
    return resp


def _parse_int_header(resp: httpx.Response, name: str, default: int = 0) -> int:
    raw = resp.headers.get(name, "").strip()
    try:
        return int(raw)
    except ValueError:
        return default


def _as_dict(v: Any) -> dict[str, Any]:
    return v if isinstance(v, dict) else {}


def _has_read_access(access: Any) -> bool:
    if not isinstance(access, dict):
        return False
    user_acc = access.get("user")
    if isinstance(user_acc, dict) and user_acc.get("library"):
        return True
    groups = access.get("groups")
    if isinstance(groups, dict):
        for g in groups.values():
            if isinstance(g, dict) and g.get("library"):
                return True
    return False


async def verify_key(api_key: str) -> dict[str, Any]:
    """Validate an API key via GET /keys/current and return user metadata."""
    key = api_key.strip()
    if not key or len(key) > 200 or any(c.isspace() for c in key):
        raise HTTPException(400, "Invalid Zotero API key format")
    async with _http_client(key) as client:
        resp = await _get(client, "/keys/current", context="API key")
    try:
        data = resp.json()
    except ValueError as exc:
        raise HTTPException(502, "Invalid response from Zotero") from exc
    if not isinstance(data, dict) or not data.get("userID"):
        raise HTTPException(502, "Unexpected Zotero key response")
    access = data.get("access", {})
    if not _has_read_access(access):
        raise HTTPException(403, "Zotero API key must allow read access to at least one library")
    return {
        "user_id": str(data["userID"]),
        "username": str(data.get("username") or ""),
        "access": access,
    }


async def list_groups(user_id: str, api_key: str) -> list[dict[str, Any]]:
    """List Zotero group libraries accessible to the user."""
    prefix = _prefix("user", user_id)
    out: list[dict[str, Any]] = []
    start = 0
    async with _http_client(api_key) as client:
        while start < MAX_GROUPS:
            resp = await _get(client, f"{prefix}/groups", params={"limit": PAGE_LIMIT, "start": start}, context="groups")
            try:
                rows = resp.json()
            except ValueError as exc:
                raise HTTPException(502, "Invalid groups response from Zotero") from exc
            if not isinstance(rows, list):
                break
            for row in rows:
                if not isinstance(row, dict) or row.get("id") is None:
                    continue
                gid = str(row["id"])
                data = _as_dict(row.get("data"))
                meta = _as_dict(row.get("meta"))
                out.append({
                    "id": gid,
                    "name": str(data.get("name") or f"Group {gid}"),
                    "type": str(data.get("type") or ""),
                    "num_items": int(meta.get("numItems") or 0),
                })
            total = _parse_int_header(resp, "Total-Results", len(rows))
            start += len(rows)
            if not rows or start >= total:
                break
    return out


async def list_collections(library_type: str, library_id: str, api_key: str) -> list[dict[str, Any]]:
    """List collections in a personal or group library."""
    prefix = _prefix(library_type, library_id)
    out: list[dict[str, Any]] = []
    start = 0
    async with _http_client(api_key) as client:
        while start < MAX_COLLECTIONS:
            resp = await _get(client, f"{prefix}/collections", params={"limit": PAGE_LIMIT, "start": start}, context="collections")
            try:
                rows = resp.json()
            except ValueError as exc:
                raise HTTPException(502, "Invalid collections response from Zotero") from exc
            if not isinstance(rows, list):
                break
            for row in rows:
                if not isinstance(row, dict) or not row.get("key"):
                    continue
                data = _as_dict(row.get("data"))
                meta = _as_dict(row.get("meta"))
                parent = data.get("parentCollection")
                out.append({
                    "key": str(row["key"]),
                    "name": str(data.get("name") or row["key"]),
                    "parent_key": str(parent) if isinstance(parent, str) and parent else "",
                    "num_items": int(meta.get("numItems") or 0),
                })
            total = _parse_int_header(resp, "Total-Results", len(rows))
            start += len(rows)
            if not rows or start >= total:
                break
    return out


async def export_biblatex(library_type: str, library_id: str, api_key: str, *,
                          collection_key: str = "", since_version: int = 0) -> dict[str, Any]:
    """Export top-level items of a library or collection as BibLaTeX.

    Uses If-Modified-Since-Version when since_version > 0 so unchanged libraries
    return quickly with 304 Not Modified.
    """
    prefix = _prefix(library_type, library_id)
    if collection_key:
        ck = _clean_key(collection_key, "collection")
        endpoint = f"{prefix}/collections/{ck}/items/top"
        ctx = f"collection {ck}"
    else:
        endpoint = f"{prefix}/items/top"
        ctx = "library"

    chunks: list[str] = []
    total_bytes = 0
    total_results = 0
    version = since_version
    start = 0
    truncated = False

    async with _http_client(api_key) as client:
        while True:
            req_headers = {"If-Modified-Since-Version": str(since_version)} if start == 0 and since_version > 0 else None
            resp = await _get(
                client,
                endpoint,
                params={"format": "biblatex", "limit": PAGE_LIMIT, "start": start},
                headers=req_headers,
                context=ctx,
                allow_304=(start == 0 and since_version > 0),
            )
            if resp.status_code == 304:
                return {"unchanged": True, "biblatex": "", "version": since_version, "item_count": 0, "truncated": False}
            if start == 0:
                version = _parse_int_header(resp, "Last-Modified-Version", since_version)
                total_results = _parse_int_header(resp, "Total-Results", 0)
            chunk = resp.text.strip()
            if chunk:
                chunk_bytes = len(chunk.encode("utf-8"))
                if total_bytes + chunk_bytes > MAX_BIB_TXT - 512:
                    raise HTTPException(413, "Zotero BibLaTeX export exceeds the 2 MB .bib file limit - sync a smaller collection instead")
                chunks.append(chunk)
                total_bytes += chunk_bytes + 2
            start += PAGE_LIMIT
            if total_results <= start:
                break
            if start >= MAX_EXPORT_ITEMS:
                truncated = True
                break

    biblatex = ("\n\n".join(chunks) + "\n") if chunks else ""
    item_count = len(BIB_KEY_RE.findall(biblatex))
    return {
        "unchanged": False,
        "biblatex": biblatex,
        "version": version,
        "item_count": item_count,
        "truncated": truncated,
    }


def _format_authors(data: dict[str, Any], meta: dict[str, Any]) -> str:
    summary = meta.get("creatorSummary")
    if isinstance(summary, str) and summary.strip():
        return summary.strip()
    creators = data.get("creators")
    if not isinstance(creators, list):
        return ""
    names: list[str] = []
    for c in creators[:3]:
        if not isinstance(c, dict):
            continue
        name = str(c.get("name") or c.get("lastName") or "").strip()
        if name:
            names.append(name)
    if len(creators) > 3 and names:
        return f"{names[0]} et al."
    return ", ".join(names)


def _extract_year(data: dict[str, Any], meta: dict[str, Any]) -> str:
    for raw in (meta.get("parsedDate"), data.get("date")):
        if isinstance(raw, str) and raw:
            m = _YEAR_RE.search(raw)
            if m:
                return m.group(1)
    return ""


async def search_items(library_type: str, library_id: str, api_key: str, query: str, *,
                       collection_key: str = "", limit: int = 25) -> list[dict[str, Any]]:
    """Search top-level Zotero items by title, creator, or year."""
    prefix = _prefix(library_type, library_id)
    if collection_key:
        ck = _clean_key(collection_key, "collection")
        endpoint = f"{prefix}/collections/{ck}/items/top"
    else:
        endpoint = f"{prefix}/items/top"
    capped = max(1, min(limit, 50))
    params: dict[str, Any] = {
        "q": query.strip(),
        "qmode": "titleCreatorYear",
        "format": "json",
        "include": "data,biblatex",
        "limit": capped,
    }
    async with _http_client(api_key) as client:
        resp = await _get(client, endpoint, params=params, context="items")
    try:
        rows = resp.json()
    except ValueError as exc:
        raise HTTPException(502, "Invalid search response from Zotero") from exc
    if not isinstance(rows, list):
        return []
    hits: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict) or not row.get("key"):
            continue
        data = _as_dict(row.get("data"))
        item_type = str(data.get("itemType") or "")
        if item_type in ("attachment", "note", "annotation"):
            continue
        meta = _as_dict(row.get("meta"))
        bib = str(row.get("biblatex") or "")
        m = BIB_KEY_RE.search(bib)
        hits.append({
            "item_key": str(row["key"]),
            "citekey": m.group(1) if m else "",
            "title": str(data.get("title") or data.get("shortTitle") or row["key"]),
            "authors": _format_authors(data, meta),
            "year": _extract_year(data, meta),
            "item_type": item_type,
            "library_type": library_type,
            "library_id": library_id,
        })
    return hits


async def get_item_biblatex(library_type: str, library_id: str, item_key: str, api_key: str) -> dict[str, str]:
    """Fetch a single Zotero item formatted as BibLaTeX."""
    prefix = _prefix(library_type, library_id)
    ik = _clean_key(item_key, "item")
    async with _http_client(api_key) as client:
        resp = await _get(client, f"{prefix}/items/{ik}", params={"format": "biblatex"}, context=f"item {ik}")
    text = resp.text.strip()
    m = BIB_KEY_RE.search(text)
    if not m:
        raise HTTPException(422, "Zotero item could not be exported as BibLaTeX")
    return {"citekey": m.group(1), "biblatex": text}
