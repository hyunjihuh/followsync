"""Pass 1 with a video model: Gemini watches the whole tutorial (frames + audio) instead of a sample of stills.

Used by pipeline.segment_all when ANALYZE_ENGINE=gemini. Output has the same shape as pipeline.segment_steps
(two-layer steps with actions), so the later passes (motion check, refine) work unchanged.
"""
import json
import re
from typing import List, Optional, Tuple

from .. import config

MODELS = [m for m in (config.GEMINI_MODEL, "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash-preview",
                      "gemini-2.5-flash") if m]

PREAMBLE = """You watch a whole paper-folding tutorial video, with its sound.
Video title: {title}
Duration: {duration} seconds
Give all times as seconds from the start of the video (numbers, e.g. 83.5), not MM:SS.
Use on-screen text, instruction diagrams (dashed fold lines, arrows), captions and speech as hints, and watch
the hands for every fold, including quick fold-and-unfold moves.
{extra}
"""


def _rules() -> str:
    from .pipeline import SEGMENT_PROMPT
    body = SEGMENT_PROMPT[SEGMENT_PROMPT.index("For each step, in order:"):]
    return body.replace("{min_step:.0f}", "3")


def _schema():
    from .pipeline import SEGMENT_SCHEMA
    return SEGMENT_SCHEMA


def segment_video(url: str, meta: dict, duration: float, captions: Optional[List[Tuple[float, str]]] = None,
                  motion_note: str = "") -> List[dict]:
    from google import genai
    from google.genai import types

    client = genai.Client(api_key=config.GEMINI_API_KEY)
    extra = motion_note
    if captions:
        extra += "Captions / on-screen text / speech found so far:\n" + \
                 "\n".join(f"[{t:.0f}s] {x}" for t, x in captions)[:8000] + "\n"
    prompt = PREAMBLE.format(title=meta.get("title") or "unknown", duration=round(duration), extra=extra) + _rules() + \
        "\n\nAnswer with JSON only, in this shape: " + json.dumps(_schema())
    fps = 2 if duration <= 360 else 1   # quick moves need >1 fps; long videos stay within the context
    video = types.Part(file_data=types.FileData(file_uri=url), video_metadata=types.VideoMetadata(fps=fps))
    last = None
    for model in MODELS:
        try:
            cfg = types.GenerateContentConfig(response_mime_type="application/json", temperature=0.2)
            res = client.models.generate_content(model=model, contents=[types.Content(role="user", parts=[
                video, types.Part(text=prompt)])], config=cfg)
            text = res.text or ""
            m = re.search(r"\{.*\}", text, re.S)
            data = json.loads(m.group(0) if m else text)
            steps = data.get("steps", data if isinstance(data, list) else [])
            print(f"[gemini] {model}: {len(steps)} steps")
            return steps
        except Exception as e:  # try the next model name
            last = e
            print(f"[gemini] {model} failed: {str(e)[:200]}")
    raise RuntimeError(f"Gemini failed: {last}")
