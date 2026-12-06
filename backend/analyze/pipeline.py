"""Analyze: YouTube link -> Tutorial (steps with time ranges + reference frames).

Owner: 영상 분석 (현지)

Pipeline
  1. fetch_video      yt-dlp downloads a low-res copy (+ captions, chapters, description)
  2. extract_frames   FFmpeg samples 1 frame per second with timestamps
  3. segment_steps    GPT looks at frames (+ those hints) and returns steps
  4. pick_ref_frames  start / mid-fold / completed frame for each step
  5. save             data/tutorials/<video_id>/tutorial.json

MOCK mode (no API key) skips all of this and returns the sample tutorial.
"""
import base64
import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import List, Optional, Tuple

from .. import config
from ..schemas import Source, Step, Tutorial

YOUTUBE_ID = re.compile(r"(?:v=|youtu\.be/|shorts/|embed/)([A-Za-z0-9_-]{11})")

Frame = Tuple[float, Path]  # (timestamp in seconds, image path)

# How many frames go to the model. Each is sent at low detail, so ~60 is cheap.
MAX_FRAMES = 60
MIN_STEP_SEC = 3.0


def ffmpeg_exe() -> str:
    """System ffmpeg if installed, otherwise the binary bundled with imageio-ffmpeg (no brew needed)."""
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def video_id_from_url(url: str) -> str:
    m = YOUTUBE_ID.search(url)
    if not m:
        raise ValueError(f"Not a YouTube link: {url}")
    return m.group(1)


def work_dir(video_id: str) -> Path:
    d = config.TUTORIAL_DIR / video_id
    d.mkdir(parents=True, exist_ok=True)
    return d


# 1 ---------------------------------------------------------------------------
def fetch_video(url: str, out_dir: Path) -> Tuple[Path, dict]:
    """Download a small copy (<=480p), then try captions separately so a caption error never blocks the video."""
    import yt_dlp

    base = {"quiet": True, "noprogress": True, "noplaylist": True, "ffmpeg_location": ffmpeg_exe(),
            "outtmpl": str(out_dir / "video.%(ext)s")}
    with yt_dlp.YoutubeDL({**base, "format": "bv*[height<=480][ext=mp4]/b[height<=480]/b"}) as ydl:
        info = ydl.extract_info(url, download=True)
        path = Path(ydl.prepare_filename(info))

    # Captions are optional hints. YouTube often rate-limits these (HTTP 429), so failures are ignored.
    if not list(out_dir.glob("video*.vtt")):
        for langs in (["en"], ["en-orig"], ["ko"]):
            try:
                with yt_dlp.YoutubeDL({**base, "skip_download": True, "writesubtitles": True,
                                       "writeautomaticsub": True, "subtitleslangs": langs,
                                       "subtitlesformat": "vtt", "ignoreerrors": True}) as ydl:
                    ydl.extract_info(url, download=True)
            except Exception:
                pass
            if list(out_dir.glob("video*.vtt")):
                break

    meta = {"title": info.get("title"), "duration": info.get("duration")}
    hints = {
        "description": (info.get("description") or "")[:3000],
        "chapters": [(c.get("start_time"), c.get("end_time"), c.get("title")) for c in (info.get("chapters") or [])],
    }
    (out_dir / "hints.json").write_text(json.dumps(hints, ensure_ascii=False, indent=2), encoding="utf-8")
    return path, meta


def read_captions(out_dir: Path) -> List[Tuple[float, str]]:
    """Parse the first .vtt file yt-dlp saved into [(start_sec, text), ...]."""
    files = sorted(out_dir.glob("video*.vtt"))
    if not files:
        return []
    lines, out, t = files[0].read_text(encoding="utf-8", errors="ignore").splitlines(), [], None
    ts = re.compile(r"(\d+):(\d+):(\d+)[.,](\d+)\s+-->")
    for line in lines:
        m = ts.match(line)
        if m:
            h, mi, s, ms = map(int, m.groups())
            t = h * 3600 + mi * 60 + s + ms / 1000
            continue
        text = re.sub(r"<[^>]+>", "", line).strip()
        if t is not None and text and "-->" not in text and not text.isdigit():
            if not out or out[-1][1] != text:  # auto captions repeat lines
                out.append((t, text))
    return out


# 2 ---------------------------------------------------------------------------
def extract_frames(video: Path, out_dir: Path, fps: float = 1.0, width: int = 512) -> List[Frame]:
    """Sample frames with FFmpeg. Returns [(timestamp_sec, path), ...]."""
    frames_dir = out_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    for old in frames_dir.glob("f_*.jpg"):
        old.unlink()
    subprocess.run(
        [ffmpeg_exe(), "-y", "-loglevel", "error", "-i", str(video),
         "-vf", f"fps={fps},scale={width}:-2", "-q:v", "4",
         str(frames_dir / "f_%05d.jpg")],
        check=True,
    )
    files = sorted(frames_dir.glob("f_*.jpg"))
    return [((i + 0.5) / fps, f) for i, f in enumerate(files)]


# 3 ---------------------------------------------------------------------------
SEGMENT_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["steps"],
    "properties": {
        "steps": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["title", "goal", "start", "end", "done_at"],
                "properties": {
                    "title": {"type": "string"},
                    "goal": {"type": "string"},
                    "start": {"type": "number"},
                    "end": {"type": "number"},
                    "done_at": {"type": "number"},
                },
            },
        }
    },
}

SEGMENT_PROMPT = """You split a hands-on video tutorial (e.g. origami) into steps a beginner can follow one at a time.
Video title: {title}
Duration: {duration} seconds
You get frames sampled every {interval:.1f} s, each labeled with its timestamp{hint_note}.
Use chapters, captions and the description as hints for where steps are and what they are called,
but trust the frames for the exact start, end and finished shape.

Return the steps in order. For each step:
- title: short action label, max 6 words (e.g. "Fold the top corners down")
- goal: what the paper looks like when the step is finished, written so someone could check it from a photo.
  Describe visible shape, creases and position. Do not describe the action or the hands.
- start, end: seconds where the step's instruction begins and ends in the video
- done_at: a moment inside [start, end] where the finished state is clearly visible and hands cover it least

Rules:
- Skip intros, outros, talking and showing the final model at the end unless it is a real step.
- One step = one change to the paper the viewer must copy. Merge tiny adjustments into the step they belong to.
- Steps must not overlap and must be in time order. Each step at least {min_step:.0f} s.
- Typical tutorials have 5 to 15 steps."""


def _sample(frames: List[Frame], limit: int) -> List[Frame]:
    if len(frames) <= limit:
        return frames
    stride = len(frames) / limit
    return [frames[int(i * stride)] for i in range(limit)]


def _data_url(p: Path) -> str:
    return "data:image/jpeg;base64," + base64.b64encode(p.read_bytes()).decode()


def _call_model(content: list) -> dict:
    """One structured-output call. Separate so tests can replace it."""
    from openai import OpenAI

    client = OpenAI(api_key=config.OPENAI_API_KEY)
    res = client.responses.create(
        model=config.ANALYZE_MODEL,
        input=[{"role": "user", "content": content}],
        text={"format": {"type": "json_schema", "name": "steps", "strict": True, "schema": SEGMENT_SCHEMA}},
    )
    return json.loads(res.output_text)


def read_hints(out_dir: Path) -> dict:
    p = out_dir / "hints.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


def segment_steps(frames: List[Frame], meta: dict, captions: Optional[List[Tuple[float, str]]] = None,
                  hints: Optional[dict] = None) -> List[dict]:
    """Ask the model for step boundaries and a checkable 'goal' per step."""
    if not frames:
        raise ValueError("No frames to analyze")
    picked = _sample(frames, MAX_FRAMES)
    duration = meta.get("duration") or frames[-1][0]
    interval = duration / max(len(picked), 1)

    hints = hints or {}
    extra = [name for name, ok in (("chapters", hints.get("chapters")), ("captions", captions),
                                   ("the video description", hints.get("description"))) if ok]
    hint_note = (", plus " + ", ".join(extra)) if extra else ""

    content = [{"type": "input_text", "text": SEGMENT_PROMPT.format(
        title=meta.get("title") or "unknown", duration=round(duration), interval=interval,
        hint_note=hint_note, min_step=MIN_STEP_SEC)}]
    if hints.get("chapters"):
        content.append({"type": "input_text", "text": "Chapters:\n" + "\n".join(
            f"[{a or 0:.0f}s-{(str(round(b)) + 's') if b else 'end'}] {t}" for a, b, t in hints["chapters"])})
    if hints.get("description"):
        content.append({"type": "input_text", "text": "Description:\n" + hints["description"]})
    if captions:
        cap_text = "\n".join(f"[{t:.0f}s] {txt}" for t, txt in captions)[:12000]
        content.append({"type": "input_text", "text": "Captions:\n" + cap_text})
    for t, p in picked:
        content.append({"type": "input_text", "text": f"t={t:.1f}s"})
        content.append({"type": "input_image", "image_url": _data_url(p), "detail": "low"})

    raw = _call_model(content).get("steps", [])
    return clean_steps(raw, duration)


def clean_steps(steps: List[dict], duration: float) -> List[dict]:
    """Sort, clamp to the video, remove overlaps, drop steps that are too short."""
    out = []
    for s in sorted(steps, key=lambda s: s["start"]):
        start = max(0.0, float(s["start"]))
        end = min(float(duration), float(s["end"]))
        if out and start < out[-1]["end"]:
            start = out[-1]["end"]
        if end - start < MIN_STEP_SEC:
            continue
        done_at = float(s.get("done_at", end))
        if not (start <= done_at <= end):
            done_at = max(start, end - 1.0)
        out.append({"title": s["title"].strip(), "goal": s["goal"].strip(),
                    "start": round(start, 1), "end": round(end, 1), "done_at": round(done_at, 1)})
    if not out:
        raise ValueError("Model returned no usable steps")
    return out


# 4 ---------------------------------------------------------------------------
def pick_ref_frames(step: dict, frames: List[Frame], video_id: str) -> List[str]:
    """Start / mid-fold / completed frames for one step.

    Completed uses the model's done_at (finished shape, hands out of the way)
    instead of the last frame, which often shows the next step starting.
    """
    if not frames:
        return []
    start, end = step["start"], step["end"]
    done = step.get("done_at", max(start, end - 0.5))
    picks = [start + 0.5, (start + done) / 2, done]
    out = []
    for t in picks:
        _, f = min(frames, key=lambda x: abs(x[0] - t))
        out.append(f"/data/tutorials/{video_id}/frames/{f.name}")
    return out


# 5 ---------------------------------------------------------------------------
def save(t: Tutorial) -> Path:
    p = work_dir(t.id) / "tutorial.json"
    p.write_text(t.model_dump_json(indent=2), encoding="utf-8")
    return p


def load_cached(video_id: str):
    p = config.TUTORIAL_DIR / video_id / "tutorial.json"
    if p.exists():
        return Tutorial.model_validate_json(p.read_text(encoding="utf-8"))
    return None


def load_sample(url: str) -> Tutorial:
    data = json.loads((config.SAMPLE_DIR / "frog.json").read_text(encoding="utf-8"))
    t = Tutorial.model_validate(data)
    try:
        vid = video_id_from_url(url)
    except ValueError:
        vid = t.source.video_id
    if vid != t.source.video_id:
        # Sample steps only fit the sample video; keep the requested video so the UI still plays it.
        t.source = Source(url=url, video_id=vid, title="(sample steps - not analyzed)")
        t.id = vid
    return t


def analyze(url: str, force: bool = False) -> Tutorial:
    vid = video_id_from_url(url)
    if not force:
        cached = load_cached(vid)
        if cached:
            return cached
    if config.MOCK:
        return load_sample(url)

    d = work_dir(vid)
    video, meta = fetch_video(url, d)
    frames = extract_frames(video, d)
    raw_steps = segment_steps(frames, meta, read_captions(d), read_hints(d))

    steps = [
        Step(index=i + 1, title=s["title"], goal=s["goal"], start=s["start"], end=s["end"],
             ref_frames=pick_ref_frames(s, frames, vid))
        for i, s in enumerate(raw_steps)
    ]
    t = Tutorial(id=vid, source=Source(url=url, video_id=vid, **meta), steps=steps, created_by="pipeline")
    save(t)
    return t
