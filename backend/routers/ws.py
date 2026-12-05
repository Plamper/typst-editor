"""WebSocket endpoint for live document sync."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, WebSocket

from backend import deps, sync

router = APIRouter()


@router.websocket("/ws/{doc_id}")
async def ws_doc(ws: WebSocket, doc_id: str) -> None:
    try:
        deps.check_doc_id(doc_id)
    except HTTPException:
        await ws.accept()
        await ws.close(code=4403)
        return
    await sync.handle(ws, doc_id)


@router.websocket("/ws/file/{project_id}/{path:path}")
async def ws_file(ws: WebSocket, project_id: str, path: str) -> None:
    """Live room of a project text file (a module): same protocol as documents."""
    from backend.services import file_rooms, project_files
    try:
        path = project_files.clean(path, new=False)
        if not project_files.is_text(path):
            raise HTTPException(400, "Not a text file")
    except HTTPException:
        await ws.accept()
        await ws.close(code=4403)
        return
    await sync.handle(ws, file_rooms.key(project_id, path))
