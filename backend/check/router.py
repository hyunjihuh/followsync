from fastapi import APIRouter, HTTPException

from .. import config
from ..analyze import pipeline
from ..schemas import CheckExplanation, CheckExplanationRequest, CheckRequest, CheckResult
from . import judge

router = APIRouter(prefix="/api", tags=["check"])


def _load_step(req: CheckRequest):
    if not config.MOCK and not config.OPENAI_API_KEY:
        raise HTTPException(503, "Set OPENAI_API_KEY to enable automatic checks")

    t = pipeline.load_cached(req.tutorial_id)
    if t is None:
        sample = pipeline.load_sample("")
        if not config.MOCK and sample.id != req.tutorial_id:
            raise HTTPException(404, "No reference frames registered for this tutorial")
        t = sample

    step = next((s for s in t.steps if s.index == req.step_index), None)
    if not step:
        raise HTTPException(404, f"Step {req.step_index} not found")
    return t, step


@router.post("/check", response_model=CheckResult)
def check(req: CheckRequest, include_explanation: bool = True, mirror_ok: bool = True):
    t, step = _load_step(req)
    try:
        return judge.judge(t, step, req.image, include_explanation=include_explanation, mirror_ok=mirror_ok)
    except judge.InvalidFrame as e:
        raise HTTPException(422, str(e)) from e
    except Exception as e:  # keep the loop alive on API hiccups
        raise HTTPException(502, "The vision model check failed. Retrying on the next frame.") from e


@router.post("/check/explanation", response_model=CheckExplanation)
def explain(req: CheckExplanationRequest):
    _, step = _load_step(req)
    try:
        reason = judge.explain_failure(step, req.image, req.phase)
    except judge.InvalidFrame as e:
        raise HTTPException(422, str(e)) from e
    return CheckExplanation(failure_reason=reason)
