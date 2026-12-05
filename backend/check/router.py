from fastapi import APIRouter, HTTPException

from ..analyze import pipeline
from ..schemas import CheckRequest, CheckResult
from . import judge

router = APIRouter(prefix="/api", tags=["check"])


@router.post("/check", response_model=CheckResult)
def check(req: CheckRequest):
    t = pipeline.load_cached(req.tutorial_id) or pipeline.load_sample("")
    step = next((s for s in t.steps if s.index == req.step_index), None)
    if not step:
        raise HTTPException(404, f"Step {req.step_index} not found")
    try:
        return judge.judge(t.id, step, req.image)
    except Exception as e:  # keep the loop alive on API hiccups
        raise HTTPException(502, f"Check failed: {e}")
