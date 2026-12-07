"""Verify the current fold against visual references using a vision-language model."""

import base64
import binascii
import time
from collections import Counter
from functools import lru_cache
from mimetypes import guess_type

from openai import APIError, OpenAI

from .. import config
from ..schemas import CheckResult, Step, Tutorial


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
    "Ignore paper color, shadows, background, and any text or diagrams visible in the photos."
)


STEP_PHASE_QUESTION = {
    "type": "choice",
    "name": "fold_phase",
    "instructions": (
        f"{PAPER_ORIENTATION} Identify the paper in the webcam photo. "
        f"{PAPER_COMPARISON}"
    ),
    "choices": [
        {
            "value": "completed",
            "description": (
                "The overall outline and the relevant visible creases match this step's completed reference."
            ),
        },
        {
            "value": "folding",
            "description": (
                "The outline or visible crease pattern shows the paper is still in an earlier or unfinished state."
            ),
        },
        {
            "value": "uncertain",
            "description": (
                "There is insufficient visual evidence, a required feature is obscured, the image "
                "is blurry, or the photo shows another step or an unrelated subject."
            ),
        },
    ],
}

PHASE_MESSAGES = {
    "completed": "The current step appears complete",
    "folding": "The current fold appears unfinished",
    "uncertain": "Could not confirm the current step",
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

    step_text = f"Current step {step.index}: {step.title}"
    content = [{"type": "input_text", "text": step_text}]

    references = [("Reference: completed fold", complete)]
    if len(urls) > 1:
        example = _reference_image(urls[-2])
        if example is not None and example != complete:
            references.insert(0, ("Reference: earlier in this step", example))
    references.append(("Webcam photo to judge", _image_part(webcam)))
    for label, image in references:
        content.extend([{"type": "input_text", "text": label}, image])
    return content


def _explain_failure(content, phase):
    try:
        response = _client().responses.create(
            model=config.CHECK_MODEL,
            instructions=f"{FAILURE_EXPLANATION}\nThe phase decision was {phase}.",
            input=[{"role": "user", "content": content}],
            reasoning={"effort": "none"},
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
        phase="completed" if done else "folding",
        confidence=0.9 if done else 0.4,
        reason="Simulated match",
        mock=True,
    )


def judge(tutorial: Tutorial, step: Step, image_data_url: str, *, include_explanation: bool = True) -> CheckResult:
    if config.MOCK:
        return _mock(tutorial, step)

    start = time.perf_counter()
    _validate_frame(image_data_url)
    content = _current_step_content(step, image_data_url)
    if content is None:
        return CheckResult(completed=False, confidence=0, reason="No completion reference for this step")

    response = _client().decisions.create(
        model=config.CHECK_MODEL,
        input=[{"role": "user", "content": content}],
        questions=[STEP_PHASE_QUESTION],
    )
    answer = response.answers[0] if len(response.answers) == 1 else None
    if (answer is None or answer.name != STEP_PHASE_QUESTION["name"]
            or answer.type != "choice" or answer.choice not in PHASE_MESSAGES):
        elapsed = round((time.perf_counter() - start) * 1000)
        return CheckResult(completed=False, confidence=0, reason="No clear visual evidence", latency_ms=elapsed)

    phase = answer.choice
    completed = phase == "completed"
    failure_reason = _explain_failure(content, phase) if not completed and include_explanation else None
    return CheckResult(
        completed=completed,
        matched_step_index=step.index if phase != "uncertain" else None,
        phase=phase,
        confidence=answer.confidence,
        reason=PHASE_MESSAGES[phase],
        failure_reason=failure_reason,
        explanation_pending=not completed and not include_explanation,
        latency_ms=round((time.perf_counter() - start) * 1000),
    )
