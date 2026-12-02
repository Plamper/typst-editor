"""Zotero API endpoints: account connection, library browsing, project .bib sync, and cite import."""
from __future__ import annotations

import asyncio
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field

from backend import deps
from backend.services import zotero as zotero_svc

router = APIRouter()


class ZoteroConnect(BaseModel):
    api_key: str = Field(min_length=1, max_length=200)


class ZoteroLinkCreate(BaseModel):
    path: str = Field(min_length=1, max_length=240)
    library_type: Literal["user", "group"]
    library_id: str = Field(min_length=1, max_length=20)
    library_name: str = Field(default="", max_length=120)
    collection_key: str = Field(default="", max_length=32)
    collection_name: str = Field(default="", max_length=120)
    overwrite: bool = False
    version: str = Field(default="", max_length=64)  # with overwrite: the file version the user agreed to replace


class ZoteroSyncReq(BaseModel):
    path: str = Field(min_length=1, max_length=240)
    force: bool = False
    version: str = Field(default="", max_length=64)  # with force: the file version the user agreed to replace


class ZoteroLinkSettings(BaseModel):
    path: str = Field(min_length=1, max_length=240)
    auto_sync: bool | None = None
    direction: Literal["pull", "both"] | None = None


class ZoteroCiteReq(BaseModel):
    library_type: Literal["user", "group"]
    library_id: str = Field(min_length=1, max_length=20)
    item_key: str = Field(min_length=1, max_length=32)
    bib_path: str = Field(min_length=1, max_length=240)


@router.get("/api/zotero/status")
def zotero_status(req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "auth", user)
    return zotero_svc.get_status(user)


@router.post("/api/zotero/connect")
async def zotero_connect(b: ZoteroConnect, req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.connect(user, b.api_key)


@router.delete("/api/zotero/disconnect")
def zotero_disconnect(req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return zotero_svc.disconnect(user)


@router.get("/api/zotero/libraries")
async def zotero_libraries(req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.list_libraries(user)


@router.get("/api/zotero/libraries/{library_type}/{library_id}/collections")
async def zotero_collections(library_type: Literal["user", "group"], library_id: str,
                             req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.list_collections(user, library_type, library_id)


@router.get("/api/zotero/search")
async def zotero_search(
    req: Request,
    q: str = Query(default="", max_length=200),
    library_type: Literal["all", "user", "group"] = "all",
    library_id: str = Query(default="", max_length=20),
    collection_key: str = Query(default="", max_length=32),
    limit: int = Query(default=25, ge=1, le=50),
    user: str = Depends(deps.me),
) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.search(
        user,
        query=q,
        library_type=library_type,
        library_id=library_id,
        collection_key=collection_key,
        limit=limit,
    )


@router.get("/api/zotero/items/{library_type}/{library_id}/{item_key}")
async def zotero_item(library_type: Literal["user", "group"], library_id: str, item_key: str,
                      req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.item_biblatex(user, library_type, library_id, item_key)


@router.post("/api/projects/{project_id}/zotero/link")
async def project_zotero_link(project_id: str, b: ZoteroLinkCreate,
                              req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.link_and_sync(
        project_id,
        user,
        path=b.path,
        library_type=b.library_type,
        library_id=b.library_id,
        library_name=b.library_name,
        collection_key=b.collection_key,
        collection_name=b.collection_name,
        overwrite=b.overwrite,
        version=b.version,
    )


@router.post("/api/projects/{project_id}/zotero/sync")
async def project_zotero_sync(project_id: str, b: ZoteroSyncReq,
                              req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.sync_link(project_id, user, path=b.path, force=b.force, version=b.version)


@router.patch("/api/projects/{project_id}/zotero/link")
def project_zotero_link_settings(project_id: str, b: ZoteroLinkSettings, req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return zotero_svc.update_link(project_id, user, path=b.path, auto_sync=b.auto_sync, direction=b.direction)


@router.delete("/api/projects/{project_id}/zotero/link")
async def project_zotero_unlink(project_id: str, req: Request, path: str = Query(min_length=1, max_length=240),
                                user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await asyncio.to_thread(zotero_svc.unlink, project_id, user, path=path)


@router.post("/api/projects/{project_id}/zotero/cite")
async def project_zotero_cite(project_id: str, b: ZoteroCiteReq,
                              req: Request, user: str = Depends(deps.me)) -> dict:
    deps.limited(req, "zotero", user)
    return await zotero_svc.cite_into_project(
        project_id,
        user,
        library_type=b.library_type,
        library_id=b.library_id,
        item_key=b.item_key,
        bib_path=b.bib_path,
    )
