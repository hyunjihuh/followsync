"""FollowSync backend. Run from the repo root:

    uvicorn backend.main:app --reload

Then open http://localhost:8000
"""
from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from starlette.responses import Response
from starlette.types import Scope

from . import config
from .analyze.router import router as analyze_router
from .check.router import router as check_router
from .phone_camera import router as phone_camera_router

app = FastAPI(title="FollowSync")
app.include_router(analyze_router)
app.include_router(check_router)
app.include_router(phone_camera_router)


@app.get("/api/health")
def health():
    return {"ok": True, "mock": config.MOCK, "check_model": config.CHECK_MODEL}


class FrontendFiles(StaticFiles):
    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        # Revalidate source files so a reload can pick up changes across JS modules.
        if path == "." or Path(path).suffix in {".html", ".js", ".css"}:
            response.headers["Cache-Control"] = "no-cache"
        return response


class DataFiles(StaticFiles):
    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        # Reference photos keep their file names when they are re-extracted (12/13: a teammate's browser
        # kept showing the old, uncovered step photos). Revalidate every time; unchanged files answer 304.
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/data", DataFiles(directory=config.DATA_DIR), name="data")
app.mount("/", FrontendFiles(directory=config.FRONTEND_DIR, html=True), name="frontend")
