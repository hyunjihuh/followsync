"""Shared data contract. Every part of the app reads and writes these shapes.

Change a field here only after telling the team: the frontend (frontend/js/api.js)
and both backend parts depend on it. See docs/data-contract.md.
"""
from typing import List, Literal, Optional

from pydantic import BaseModel, Field


# ---------- Tutorial (output of Analyze, input of everything else) ----------

class Source(BaseModel):
    type: Literal["youtube", "file"] = "youtube"
    url: str
    video_id: str
    title: Optional[str] = None
    duration: Optional[float] = None  # seconds


class Action(BaseModel):
    t: float = Field(..., description="Second in the video where this action starts")
    text: str = Field(..., description="One short instruction, e.g. 'Fold the right edge to the left edge and unfold'")
    image: Optional[str] = Field(None, description="URL of a small frame showing this action (shown next to the text)")


class Step(BaseModel):
    index: int = Field(..., description="1-based step number")
    title: str = Field(..., description="Short label shown in the UI, e.g. 'Fold in half'")
    goal: str = Field(..., description="What the paper looks like when this step is done.")
    completion_criteria: List[str] = Field(
        default_factory=list,
        description="Observable conditions that must all be visible for completion.",
    )
    start: float = Field(..., description="Segment start in seconds")
    end: float = Field(..., description="Segment end in seconds")
    ref_frames: List[str] = Field(default_factory=list,
                                  description="URLs of reference frames: start, mid-fold, completed")
    actions: List["Action"] = Field(default_factory=list,
                                    description="Every hand action inside this step, in order (guide text)")
    orientation_matters: bool = Field(False, description="True if the paper must face a certain way here; "
                                      "otherwise rotated, mirrored or turned-over results also count")
    tricky: bool = Field(False, description="Step uses a hard fold technique (collapse, tuck, reverse fold ...); "
                         "playback starts slower here. Set by a fixed rule, not by the model")
    tricky_reason: str = Field("", description="The technique word that made the step tricky")


class Tutorial(BaseModel):
    id: str
    source: Source
    steps: List[Step]
    created_by: Literal["pipeline", "sample", "manual"] = "pipeline"
    version: int = 1
    # Part of the video frame to cover, as fractions [x, y, w, h]. Used to hide an on-screen
    # folding diagram so test participants follow the video instead of the diagram.
    mask: Optional[List[float]] = None
    # Fill color of that cover, matched by hand to the video's background (test videos only).
    mask_color: Optional[str] = None


class AnalyzeRequest(BaseModel):
    url: str
    force: bool = False  # ignore cache and re-analyze


# ---------- Check (webcam frame -> matched step and folding state) ----------

# in_progress: this step is not finished yet (still folding). Quiet in the app: the step just keeps looping.
# uncertain: too little of the paper is visible to judge. wrong: a visible mistake.
CheckPhase = Literal["completed", "in_progress", "uncertain", "wrong"]

class CheckRequest(BaseModel):
    tutorial_id: str
    step_index: int
    image: str = Field(..., description="Webcam frame as a data URL (image/jpeg;base64,...)")


class CheckResult(BaseModel):
    completed: bool
    matched_step_index: Optional[int] = None
    phase: CheckPhase = "uncertain"
    confidence: float = Field(..., ge=0, le=1)
    reason: str = ""
    latency_ms: int = 0
    mock: bool = False
