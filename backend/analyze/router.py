from fastapi import APIRouter, HTTPException

from ..schemas import AnalyzeRequest, Tutorial
from . import pipeline

router = APIRouter(prefix="/api", tags=["analyze"])


@router.post("/analyze", response_model=Tutorial)
def analyze(req: AnalyzeRequest):
    try:
        pipeline.video_id_from_url(req.url)
    except ValueError as e:
        raise HTTPException(400, str(e))
    try:
        return pipeline.analyze(req.url, force=req.force)
    except Exception as e:  # download, ffmpeg or model failure
        raise HTTPException(502, f"Analyze failed: {e}")


@router.get("/tutorials/{tutorial_id}", response_model=Tutorial)
def get_tutorial(tutorial_id: str):
    t = pipeline.load_cached(tutorial_id)
    if not t:
        raise HTTPException(404, "Tutorial not analyzed yet")
    return t
