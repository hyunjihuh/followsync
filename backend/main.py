"""FollowSync backend. Run from the repo root:

    uvicorn backend.main:app --reload

Then open http://localhost:8000
"""
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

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


app.mount("/data", StaticFiles(directory=config.DATA_DIR), name="data")
app.mount("/", StaticFiles(directory=config.FRONTEND_DIR, html=True), name="frontend")
