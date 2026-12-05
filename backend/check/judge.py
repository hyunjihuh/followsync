"""Check: one webcam frame + the current step -> is the step done?

Owner: step matching / sync

Ported from the W14 PoC. Changes based on the feasibility test:
  - compares with the CURRENT step only (next-step text confused the check)
  - sends the reference frame of the completed step when available
  - image detail and reasoning effort are configurable (latency)
"""
import base64
import json
import time
from collections import defaultdict
from pathlib import Path

from .. import config
from ..schemas import CheckResult, Step

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["completed", "confidence", "reason"],
    "properties": {
        "completed": {"type": "boolean"},
        "confidence": {"type": "number"},
        "reason": {"type": "string"},
    },
}

PROMPT = """You check progress in a hands-on paper-folding tutorial.
Target step {index}: "{title}". When this step is done: {goal}
{ref_note}
Decide whether the user's paper has reached the completed state of the target step (or later).
Ignore hands, background, lighting and paper color. If hands hide the paper, answer completed=false with low confidence.
Keep reason under 12 words."""


def _local_ref_as_data_url(url: str):
    """Reference frames are served from /data/...; read them from disk instead of over HTTP."""
    if not url.startswith("/data/"):
        return url
    p = config.ROOT / url.lstrip("/")
    if not p.exists():
        return None
    return "data:image/jpeg;base64," + base64.b64encode(p.read_bytes()).decode()


_mock_calls = defaultdict(int)


def _mock(tutorial_id: str, step: Step) -> CheckResult:
    """Pretend the user finishes each step after ~3 checks, so the UI flow can be tested without a key."""
    k = (tutorial_id, step.index)
    _mock_calls[k] += 1
    done = _mock_calls[k] >= 3
    return CheckResult(completed=done, confidence=0.9 if done else 0.4,
                       reason="mock: done" if done else "mock: not yet", mock=True)


def judge(tutorial_id: str, step: Step, image_data_url: str) -> CheckResult:
    if config.MOCK:
        return _mock(tutorial_id, step)

    from openai import OpenAI
    client = OpenAI(api_key=config.OPENAI_API_KEY)

    ref = _local_ref_as_data_url(step.ref_frames[-1]) if step.ref_frames else None
    text = PROMPT.format(
        index=step.index, title=step.title, goal=step.goal,
        ref_note=("Image 1 is the completed step from the tutorial. The last image is the user's paper now."
                  if ref else "The image is the user's paper now."),
    )
    content = [{"type": "input_text", "text": text}]
    if ref:
        content.append({"type": "input_image", "image_url": ref, "detail": config.CHECK_IMAGE_DETAIL})
    content.append({"type": "input_image", "image_url": image_data_url, "detail": config.CHECK_IMAGE_DETAIL})

    kwargs = dict(
        model=config.CHECK_MODEL,
        input=[{"role": "user", "content": content}],
        text={"format": {"type": "json_schema", "name": "check", "strict": True, "schema": SCHEMA}},
    )
    if config.CHECK_REASONING_EFFORT:
        kwargs["reasoning"] = {"effort": config.CHECK_REASONING_EFFORT}

    t0 = time.time()
    res = client.responses.create(**kwargs)
    out = json.loads(res.output_text)
    out["latency_ms"] = int((time.time() - t0) * 1000)
    return CheckResult(**out)
