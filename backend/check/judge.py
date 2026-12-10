"""Verify the current fold against visual references using a vision-language model."""

import base64
import binascii
import time
from collections import Counter
from functools import lru_cache
from mimetypes import guess_type

from openai import APIError, OpenAI
from pydantic import BaseModel, Field

from .. import config
from ..schemas import CheckPhase, CheckResult, Step, Tutorial


class InvalidFrame(ValueError):
    """The submitted webcam frame is not an image data URL."""


PAPER_ORIENTATION = (
    "Direction words in the title such as bottom, top, left, and right refer to positions on "
    "the reference paper. Find the corresponding corners or edges on the webcam paper after "
    "aligning orientations, even if those locations are on different sides of the image."
)
PAPER_COMPARISON = (
    "Compare the overall outline and the layout of visible creases, aligned relative to the "
    "paper's own edges. Imagine rotating the sheet until those edges correspond and flattening "
    "any springback. Lift, curl, smooth bending, and orientation are expected variations. "
    "An otherwise identical fold is completed after any rotation. For a guide-crease step, "
    "identify that step's crease in the correct region of the paper, without counting a similar "
    "crease already present in another region. If the change cannot be seen, answer uncertain. "
    "Ignore paper color, shadows, background, and any text or diagrams visible in the photos. "
    "A mirror image of the reference is not a difference unless the step says the paper must face a certain way."
)


class FoldAssessment(BaseModel):
    phase: CheckPhase
    confidence: float = Field(ge=0, le=1, description="Estimated confidence in the selected phase.")


STEP_PHASE_INSTRUCTIONS = (
    "Compare the paper in the webcam photo with the completed reference photo. "
    "If a reference of the paper before this step is given, the step is the change between the two "
    "references: choose completed only when that change is visible on the webcam paper, and never "
    "when the webcam paper still matches the before reference. "
    "Choose completed only when both the overall outline and the visible crease pattern match. "
    "Allow for rotation, lift, and curl when the outline and crease pattern can still be compared. "
    "Choose wrong only when you can clearly see a wrong origami shape or misplaced fold that shows a mistake in this step. "
    "Choose uncertain when the fold may still be in progress or the visible evidence is insufficient "
    "to establish completion or a definite mistake."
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
    "uncertain": "The current fold cannot be confirmed",
    "wrong": "The current fold appears incorrect",
}

FAILURE_EXPLANATION = (
    "Independently compare the webcam photo with the completed reference for the displayed step. "
    f"{PAPER_ORIENTATION} {PAPER_COMPARISON} "
    "In one short Korean sentence, report a visible difference in the overall outline or crease "
    "pattern, or say which feature cannot be verified. Mention a missing crease only if it is "
    "clearly visible on the completed paper. If there is no clear difference, say so."
)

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
        head += [{"type": "input_text", "text": "Reference: paper before this step"}, before]
    return head + [
        {"type": "input_text", "text": "Reference: completed fold"},
        complete,
        {"type": "input_text", "text": "Webcam photo to judge"},
        _image_part(webcam),
    ]


def _explain_failure(content, phase):
    try:
        response = _client().responses.create(
            model=config.CHECK_MODEL,
            service_tier=config.CHECK_SERVICE_TIER,
            reasoning={"effort": config.CHECK_REASONING_EFFORT},
            instructions=f"{FAILURE_EXPLANATION}\nThe phase decision was {phase}.",
            input=[{"role": "user", "content": content}],
            max_output_tokens=96,
            store=False,
            timeout=5.0,
        )
    except APIError:
        return None
    if response.status != "completed":
        return None
    return " ".join(response.output_text.split()) or None


def explain_failure(step: Step, image_data_url: str, phase: str) -> str | None:
    if config.MOCK:
        return None

    _validate_frame(image_data_url)
    content = _current_step_content(step, image_data_url)
    return _explain_failure(content, phase) if content is not None else None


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


def judge(tutorial: Tutorial, step: Step, image_data_url: str, *, include_explanation: bool = True,
          mirror_ok: bool = True) -> CheckResult:
    if config.MOCK:
        return _mock(tutorial, step)

    start = time.perf_counter()
    _validate_frame(image_data_url)
    content = _current_step_content(step, image_data_url)
    if content is None:
        return CheckResult(completed=False, confidence=0, reason="No completion reference for this step")

    response = _client().responses.parse(
        model=config.CHECK_MODEL,
        service_tier=config.CHECK_SERVICE_TIER,
        reasoning={"effort": config.CHECK_REASONING_EFFORT},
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
    completed = phase == "completed"
    failure_reason = _explain_failure(content, phase) if not completed and include_explanation else None
    return CheckResult(
        completed=completed,
        matched_step_index=step.index,
        phase=phase,
        confidence=answer.confidence,
        reason=PHASE_MESSAGES[phase],
        failure_reason=failure_reason,
        explanation_pending=not completed and not include_explanation,
        latency_ms=round((time.perf_counter() - start) * 1000),
    )
