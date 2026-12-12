"""Verify the current fold against visual references using a vision-language model."""

import base64
import binascii
import time
from collections import Counter
from functools import lru_cache
from mimetypes import guess_type

from openai import OpenAI
from pydantic import BaseModel, Field

from .. import config
from ..schemas import CheckPhase, CheckResult, Step, Tutorial


class InvalidFrame(ValueError):
    """The submitted webcam frame is not an image data URL."""


class FoldAssessment(BaseModel):
    phase: CheckPhase
    confidence: float = Field(ge=0, le=1, description="Estimated confidence in the selected phase.")


COMPLETED_CONFIDENCE_THRESHOLD = 0.60

STEP_PHASE_INSTRUCTIONS = (
    "Compare the webcam photo with the Completed reference. "
    "Use the Before reference, if provided, to identify what this step changes.\n"
    "Compare only the real paper's overall outline and visible crease pattern. "
    "Allow rotation, lift, and curl when the outline and creases can still be compared.\n"
    "The user's paper may be any color, often with a white back: never judge by color. Where the "
    "reference shows its front and back sides, compare which side is up by the contrast between the "
    "two sides, not by the colors themselves. A small instruction diagram drawn over a reference is not "
    "paper and may show another step: ignore it and judge only the real paper.\n"
    "Choose one phase:\n"
    "- completed: The paper's outline and visible crease pattern match Completed for this step.\n"
    "- in_progress: The paper still looks like Before or is mid-fold: this step is not finished yet, "
    "but nothing is folded in the wrong place.\n"
    "- uncertain: Too little of the paper is visible (covered by hands, out of frame, blurred) to judge it.\n"
    "- wrong: A visible misplaced fold or incorrect shape clearly shows a mistake in this step."
)

# A mirror image of the reference (the same fold made on the opposite side, or the sheet turned
# over) gives the same result, so it counts unless the analysis marked this step as one where
# the paper must face a certain way (Step.orientation_matters).
MIRROR_OK = (
    "A mirror image of the completed reference also counts as completed: the same fold made on "
    "the opposite side, folded in the opposite direction, or with the sheet turned over, as long "
    "as the resulting shape and crease layout are the same up to reflection."
)
MIRROR_STRICT = (
    "In this step the paper must face the same way as the reference: a mirror image or the other "
    "side of the sheet does not count as completed."
)


def _phase_instructions(step: Step, mirror_ok: bool) -> str:
    strict = not mirror_ok or getattr(step, "orientation_matters", False)
    extra = MIRROR_STRICT if strict else MIRROR_OK
    return f"{STEP_PHASE_INSTRUCTIONS}\n{extra}"


PHASE_MESSAGES = {
    "completed": "The current step appears complete",
    "in_progress": "This step is not finished yet",
    "uncertain": "The current fold cannot be confirmed",
    "wrong": "The current fold appears incorrect",
}

IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
IMAGE_DATA_HEADERS = {f"data:{mime};base64" for mime in IMAGE_TYPES}
_mock_calls = Counter()


@lru_cache(maxsize=1)
def _client():
    return OpenAI(api_key=config.OPENAI_API_KEY, timeout=15, max_retries=0)


def _image_part(data_url):
    return {"type": "input_image", "image_url": data_url, "detail": config.CHECK_IMAGE_DETAIL}


def _validate_frame(data_url):
    header, _, data = data_url.partition(",")
    try:
        if header not in IMAGE_DATA_HEADERS or not base64.b64decode(data, validate=True):
            raise InvalidFrame("Expected a JPEG, PNG, or WebP image data URL")
    except binascii.Error as exc:
        raise InvalidFrame("Could not decode the webcam image") from exc


def _reference_image(url):
    if not url.startswith("/data/"):
        return None
    path = (config.ROOT / url.lstrip("/")).resolve()
    # An unmasked copy (step-03-c.raw.jpg) is used if a bundle has one. 12/12 현지: bundles ship
    # without them for now, so the judge sees the same masked photo as people (no diagram to confuse it).
    raw = path.with_name(path.stem + ".raw" + path.suffix)
    if raw.exists():
        path = raw
    mime = guess_type(path.name)[0]
    if not path.is_relative_to(config.DATA_DIR.resolve()) or mime not in IMAGE_TYPES:
        return None
    try:
        data = path.read_bytes()
    except OSError:
        return None
    return _image_part(f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}")


def _current_step_content(step, webcam):
    urls = step.ref_frames
    if not urls:
        return None
    complete = _reference_image(urls[-1])
    if complete is None:
        return None
    # The paper as this step begins. Without it the model calls the previous step's shape
    # "completed" when the two look alike, and cannot tell which change this step adds.
    before = _reference_image(urls[0]) if len(urls) > 1 else None
    head = [{"type": "input_text", "text": f"Current step {step.index}: {step.title}"}]
    if before is not None:
        head += [{"type": "input_text", "text": "Before reference"}, before]
    return head + [
        {"type": "input_text", "text": "Completed reference"},
        complete,
        {"type": "input_text", "text": "Webcam photo to judge"},
        _image_part(webcam),
    ]


def _mock(tutorial, step):
    key = (tutorial.id, step.index)
    _mock_calls[key] += 1
    done = _mock_calls[key] >= 3
    return CheckResult(
        completed=done,
        matched_step_index=step.index,
        phase="completed" if done else "uncertain",
        confidence=0.9 if done else 0.4,
        reason="Simulated match",
        mock=True,
    )


def judge(tutorial: Tutorial, step: Step, image_data_url: str, *, mirror_ok: bool = True) -> CheckResult:
    if config.MOCK:
        return _mock(tutorial, step)

    start = time.perf_counter()
    _validate_frame(image_data_url)
    content = _current_step_content(step, image_data_url)
    if content is None:
        return CheckResult(completed=False, confidence=0, reason="No completion reference for this step")

    response = _client().responses.parse(
        model=config.CHECK_MODEL,
        instructions=_phase_instructions(step, mirror_ok),
        input=[{"role": "user", "content": content}],
        text_format=FoldAssessment,
        max_output_tokens=80,
        store=False,
    )
    answer = response.output_parsed if response.status == "completed" else None
    if answer is None:
        elapsed = round((time.perf_counter() - start) * 1000)
        return CheckResult(completed=False, confidence=0, reason="No clear visual evidence", latency_ms=elapsed)

    phase = answer.phase
    if phase == "completed" and answer.confidence <= COMPLETED_CONFIDENCE_THRESHOLD:
        phase = "uncertain"

    return CheckResult(
        completed=phase == "completed",
        matched_step_index=step.index,
        phase=phase,
        confidence=answer.confidence,
        reason=PHASE_MESSAGES[phase],
        latency_ms=round((time.perf_counter() - start) * 1000),
    )
