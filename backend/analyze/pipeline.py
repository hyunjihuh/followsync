"""Analyze: YouTube link -> Tutorial (steps with time ranges + reference frames).

Owner: 영상 분석 (현지)

Pipeline
  1. fetch_video      yt-dlp downloads a low-res copy (+ captions, chapters, description)
  2. extract_frames   FFmpeg samples 1 frame per second with timestamps
  3. segment_steps    pass 1: GPT sees up to 120 frames (+ hints) and proposes steps
     split_long_steps  steps over 40 s get a dense second look and are split at each new shape
  4. refine_steps     pass 2: GPT re-checks every 1 s frame around each step's start and
                      finish, picks the clearest "done" frame and rewrites the goal to match it
  5. pick_ref_frames  start / mid-fold / completed frame for each step
  6. save             data/tutorials/<video_id>/tutorial.json

progress(video_id) reports which stage is running, for the UI.

MOCK mode (no API key) skips all of this and returns the sample tutorial.
"""
import base64
import json
import re
import shutil
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

from .. import config
from ..schemas import Source, Step, Tutorial

YOUTUBE_ID = re.compile(r"(?:v=|youtu\.be/|shorts/|embed/)([A-Za-z0-9_-]{11})")

Frame = Tuple[float, Path]  # (timestamp in seconds, image path)

# Pass 1 frame budget. Low detail images are ~85 tokens each, so 120 is cheap (~2 s apart for a 4 min video).
MAX_FRAMES = 120
MIN_STEP_SEC = 3.0
# Pass 2: frames (1 per second) looked at around each step's start and finish, steps per model call.
START_WINDOW = (-5, 3)
DONE_WINDOW = (-5, 7)   # reaches past the finish: presenters often lift their hands right after a fold
MAX_CANDIDATES = 8
MAX_DONE_CANDIDATES = 10
DONE_DETAIL = "high"    # done candidates at full 512 px so the model can see how much hands cover
REFINE_CHUNK = 4
# Pass 1.5: steps longer than this get a dense second look and are split if they hide several shapes.
SPLIT_OVER_SEC = 40.0
SPLIT_MAX_FRAMES = 40

# ---------------------------------------------------------------------------
_progress: Dict[str, dict] = {}
_lock = threading.Lock()


def set_progress(video_id: str, stage: str, detail: str = "") -> None:
    with _lock:
        _progress[video_id] = {"stage": stage, "detail": detail, "t": time.time()}


def progress(video_id: str) -> dict:
    with _lock:
        return dict(_progress.get(video_id) or {"stage": "idle", "detail": ""})


def js_runtimes() -> Optional[dict]:
    """yt-dlp needs a JS runtime for YouTube. The pip package 'deno' ships one, so no brew needed."""
    try:
        import deno
        return {"deno": {"path": deno.find_deno_bin()}}
    except Exception:
        return None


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
    """Download a small copy (<=480p), then try captions separately so a caption error never blocks the video.

    Re-analysis reuses an earlier download (also avoids YouTube rate limits).
    """
    hints_p = out_dir / "hints.json"
    existing = [p for p in out_dir.glob("video.*") if p.suffix in (".mp4", ".webm", ".mkv")]
    if existing and hints_p.exists():
        h = json.loads(hints_p.read_text(encoding="utf-8"))
        if h.get("duration"):
            return existing[0], {"title": h.get("title"), "duration": h.get("duration")}

    import yt_dlp

    base = {"quiet": True, "noprogress": True, "noplaylist": True, "ffmpeg_location": ffmpeg_exe(),
            "outtmpl": str(out_dir / "video.%(ext)s")}
    if js_runtimes():
        base["js_runtimes"] = js_runtimes()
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
        **meta,
        "description": (info.get("description") or "")[:3000],
        "chapters": [(c.get("start_time"), c.get("end_time"), c.get("title")) for c in (info.get("chapters") or [])],
    }
    hints_p.write_text(json.dumps(hints, ensure_ascii=False, indent=2), encoding="utf-8")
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
    marker = frames_dir / f".done_{fps}_{width}"
    if marker.exists():
        files = sorted(frames_dir.glob("f_*.jpg"))
        return [((i + 0.5) / fps, f) for i, f in enumerate(files)]
    for old in frames_dir.glob("f_*.jpg"):
        old.unlink()
    subprocess.run(
        [ffmpeg_exe(), "-y", "-loglevel", "error", "-i", str(video),
         "-vf", f"fps={fps},scale={width}:-2", "-q:v", "4",
         str(frames_dir / "f_%05d.jpg")],
        check=True,
    )
    marker.touch()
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
                "required": ["title", "goal", "start", "end", "done_at", "flip_only"],
                "properties": {
                    "title": {"type": "string"},
                    "goal": {"type": "string"},
                    "start": {"type": "number"},
                    "end": {"type": "number"},
                    "done_at": {"type": "number"},
                    "flip_only": {"type": "boolean"},
                },
            },
        }
    },
}

SEGMENT_PROMPT = """You split a hands-on video tutorial (e.g. origami) into steps a beginner can follow one at a time.
After each step the app photographs the user's paper and compares it with the tutorial, so every step must end
in a shape that looks different from the step before.

Video title: {title}
Duration: {duration} seconds
You get frames sampled every {interval:.1f} s, each labeled with its timestamp{hint_note}.
Use chapters, captions and the description as hints for where steps are and what they are called,
but trust the frames for the exact start, end and finished shape.

For each step, in order:
- title: short action label, max 6 words, starting with a verb (e.g. "Fold the top corners down")
- goal: what the paper looks like when the step is finished, written so someone could check it from a photo.
  Describe outline shape, which edges or points meet, visible creases and flaps. Do not describe the action or hands.
- start, end: seconds where the step's instruction begins and ends in the video
- done_at: a moment inside [start, end] where the finished shape is clearly visible and hands cover it least
- flip_only: true ONLY if nothing is folded, creased or unfolded in this step: the paper is just turned over,
  rotated, or held up to show. Making or unfolding a crease is NOT flip_only.

How big a step is:
- A step ends when the paper reaches a new, stable shape that could be photographed and compared.
- The same fold done on the left and right side (mirror folds) is ONE step, even if shown one after the other.
- Fold-and-unfold to make a guide crease is one step; its goal describes the crease lines left on the paper.
- Checking, flattening, sharpening creases and adjusting are not steps: merge them into the step they belong to.
- Skip intros, outros, talking heads, materials lists and showing off the finished model.
- Steps must not overlap and must be in time order. Each step at least {min_step:.0f} s.
- Scale with the video: usually one step per 15-40 s of actual folding. A step that spans more than
  about 60 s almost always hides several shape changes; split it at each new stable shape."""

SPLIT_PROMPT = """One step of a paper-folding tutorial was marked as a single step, but it is long ({length:.0f} s),
so it may contain several shape changes. Frames from this part of the video are below, about {interval:.1f} s apart.

Step as marked: "{title}" ({start:.0f}s-{end:.0f}s). Finished state: {goal}
Paper at the start of this part: {prev_goal}

Split it into sub-steps, one per new, stable shape a beginner would copy and could check from a photo.
Mirror folds (same fold on left and right) stay ONE sub-step. Fold-and-unfold for a crease is one sub-step.
Checking, flattening, sharpening creases, adjusting or talking are NOT sub-steps: include them in the sub-step
before. If it really is one shape change, return exactly one sub-step covering the whole range.
Use the same fields as before (title, goal, start, end, done_at, flip_only). Times must stay within {start:.0f}-{end:.0f} s."""

REFINE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["steps"],
    "properties": {
        "steps": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["index", "start", "done_at", "done_clear", "goal"],
                "properties": {
                    "index": {"type": "integer"},
                    "start": {"type": "number"},
                    "done_at": {"type": "number"},
                    "done_clear": {"type": "boolean"},
                    "goal": {"type": "string"},
                },
            },
        }
    },
}

REFINE_PROMPT = """You are fixing the timing of steps in a paper-folding tutorial. Frames are 1 second apart.
For each step you get its title, its finished-state description, the previous step's finished state,
and two sets of frames: S (around where the step starts) and D (around where it finishes).

For each step return:
- index: the step number given
- start: the S timestamp where the paper still looks like the previous step's finished state and this step's
  folding is about to begin (pick the last such frame)
- done_at: the D timestamp that best shows THIS step's finished shape: the fold is complete, the paper is still,
  and hands, fingers and shadows cover it least. Prefer a frame where the hands have moved away from the paper,
  even if it is a few seconds later, as long as the next fold has not started yet.
  Never pick a frame where the next fold has already started, or where on-screen text hides the paper.
- done_clear: true if the finished shape of this step can be recognized in that frame (hands holding or touching
  the paper are fine). false if hands, motion blur or on-screen text hide the part that defines this step.
- goal: rewrite the finished-state description so it matches exactly what the chosen done_at frame shows
  (outline shape, which edges or points meet, creases, flaps). 1-2 sentences, no hands, no actions.

Only use timestamps that appear in the frame labels."""


def _sample(frames: List[Frame], limit: int) -> List[Frame]:
    if len(frames) <= limit:
        return frames
    stride = len(frames) / limit
    return [frames[int(i * stride)] for i in range(limit)]


def _data_url(p: Path) -> str:
    return "data:image/jpeg;base64," + base64.b64encode(p.read_bytes()).decode()


def _call_model(content: list, schema: dict = SEGMENT_SCHEMA, name: str = "steps") -> dict:
    """One structured-output call. Separate so tests can replace it."""
    from openai import OpenAI

    client = OpenAI(api_key=config.OPENAI_API_KEY)
    res = client.responses.create(
        model=config.ANALYZE_MODEL,
        input=[{"role": "user", "content": content}],
        text={"format": {"type": "json_schema", "name": name, "strict": True, "schema": schema}},
    )
    return json.loads(res.output_text)


def read_hints(out_dir: Path) -> dict:
    p = out_dir / "hints.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


def segment_steps(frames: List[Frame], meta: dict, captions: Optional[List[Tuple[float, str]]] = None,
                  hints: Optional[dict] = None) -> List[dict]:
    """Pass 1: step boundaries and a checkable 'goal' per step from a sparse set of frames."""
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

    raw = _call_model(content, SEGMENT_SCHEMA, "steps").get("steps", [])
    return clean_steps(merge_no_change(raw), duration)


def merge_no_change(steps: List[dict]) -> List[dict]:
    """Steps that only flip, rotate or show the paper can't be checked by camera.
    Fold them into the next step: its video segment then starts with the flip and its title says so.
    A trailing one is just showing the finished model, so it is dropped."""
    steps = sorted(steps, key=lambda s: s["start"])
    out, carry = [], None
    for s in steps:
        s = dict(s)
        if carry:
            s["start"] = carry["start"]
            s["title"] = f"{carry['title'].rstrip('.')}, then {s['title'][:1].lower()}{s['title'][1:]}"
            carry = None
        if s.get("flip_only") is True:
            carry = s
            continue
        out.append(s)
    return out or steps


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


def _split_one(s: dict, prev_goal: str, frames: List[Frame], captions) -> List[dict]:
    seg = [f for f in frames if s["start"] <= f[0] <= s["end"]]
    picked = _sample(seg, SPLIT_MAX_FRAMES)
    if len(picked) < 4:
        return [s]
    length = s["end"] - s["start"]
    content = [{"type": "input_text", "text": SPLIT_PROMPT.format(
        length=length, interval=length / len(picked), title=s["title"], start=s["start"], end=s["end"],
        goal=s["goal"], prev_goal=prev_goal)}]
    if captions:
        cap = [f"[{t:.0f}s] {txt}" for t, txt in captions if s["start"] - 2 <= t <= s["end"]]
        if cap:
            content.append({"type": "input_text", "text": "Captions in this part:\n" + "\n".join(cap)[:4000]})
    for t, p in picked:
        content.append({"type": "input_text", "text": f"t={t:.1f}s"})
        content.append({"type": "input_image", "image_url": _data_url(p), "detail": "low"})
    subs = _call_model(content, SEGMENT_SCHEMA, "split").get("steps", [])
    subs = [x for x in subs if s["start"] - 1 <= x["start"] < s["end"]]
    if len(subs) <= 1:
        return [s]
    subs = sorted(subs, key=lambda x: x["start"])
    subs[0]["start"] = s["start"]
    subs[-1]["end"] = s["end"]
    return clean_steps(merge_no_change(subs), s["end"])


def split_long_steps(steps: List[dict], frames: List[Frame], duration: float, captions=None) -> List[dict]:
    """Pass 1.5: the rough pass tends to lump several folds together in long stretches.
    Look at every long step with dense frames and split it where the paper reaches a new shape."""
    long_ids = [i for i, s in enumerate(steps) if s["end"] - s["start"] > SPLIT_OVER_SEC]
    if not long_ids:
        return steps
    parts: Dict[int, List[dict]] = {}
    with ThreadPoolExecutor(max_workers=4) as ex:
        futs = {i: ex.submit(_split_one, steps[i], steps[i - 1]["goal"] if i else "flat unfolded paper",
                             frames, captions) for i in long_ids}
        for i, f in futs.items():
            try:
                parts[i] = f.result()
            except Exception as e:  # keep the long step as it was
                print(f"[analyze] split failed: {e}")
    out = []
    for i, s in enumerate(steps):
        out.extend(parts.get(i, [s]))
    return clean_steps(out, duration)


# 4 ---------------------------------------------------------------------------
def _window(frames: List[Frame], lo: float, hi: float, limit: int = MAX_CANDIDATES) -> List[Frame]:
    picked = [f for f in frames if lo <= f[0] <= hi]
    return _sample(picked, limit)


def _candidates(steps: List[dict], frames: List[Frame], duration: float) -> List[dict]:
    """Start and done candidate frames for each step, kept inside the neighbouring steps."""
    out = []
    for i, s in enumerate(steps):
        prev_done = steps[i - 1]["done_at"] if i else 0.0
        next_start = steps[i + 1]["start"] if i + 1 < len(steps) else duration
        S = _window(frames, max(prev_done, s["start"] + START_WINDOW[0]), min(s["done_at"] - 1, s["start"] + START_WINDOW[1]))
        D = _window(frames, max(s["start"] + 1, s["done_at"] + DONE_WINDOW[0]),
                    min(next_start + 2, s["done_at"] + DONE_WINDOW[1]), MAX_DONE_CANDIDATES)
        out.append({"S": S, "D": D})
    return out


def _refine_chunk(chunk: List[Tuple[int, dict, Optional[dict], dict]]) -> Dict[int, dict]:
    content = [{"type": "input_text", "text": REFINE_PROMPT}]
    for idx, s, prev, cand in chunk:
        content.append({"type": "input_text", "text":
            f"\n=== Step {idx}: {s['title']}\nFinished state: {s['goal']}\n"
            f"Previous step finished state: {prev['goal'] if prev else 'flat unfolded paper'}"})
        for tag in ("S", "D"):
            for t, p in cand[tag]:
                content.append({"type": "input_text", "text": f"step {idx} {tag} t={t:.1f}s"})
                content.append({"type": "input_image", "image_url": _data_url(p),
                                "detail": DONE_DETAIL if tag == "D" else "low"})
    res = _call_model(content, REFINE_SCHEMA, "refine").get("steps", [])
    return {int(r["index"]): r for r in res}


def _snap(t: float, cands: List[Frame], fallback: float) -> float:
    if not cands:
        return fallback
    return min(cands, key=lambda f: abs(f[0] - t))[0]


def refine_steps(steps: List[dict], frames: List[Frame], duration: float,
                 on_progress: Optional[Callable[[str], None]] = None) -> List[dict]:
    """Pass 2: exact start, clearest 'done' frame, and a goal that matches that frame.
    Any chunk that fails keeps its pass-1 values, so refinement can only help."""
    cands = _candidates(steps, frames, duration)
    jobs = []
    for i in range(0, len(steps), REFINE_CHUNK):
        jobs.append([(j + 1, steps[j], steps[j - 1] if j else None, cands[j])
                     for j in range(i, min(i + REFINE_CHUNK, len(steps)))])
    results: Dict[int, dict] = {}
    done_jobs = 0
    with ThreadPoolExecutor(max_workers=4) as ex:
        futures = [ex.submit(_refine_chunk, job) for job in jobs]
        for fut in futures:
            try:
                results.update(fut.result())
            except Exception as e:  # keep pass-1 values for this chunk
                print(f"[analyze] refine chunk failed: {e}")
            done_jobs += 1
            if on_progress:
                on_progress(f"{done_jobs}/{len(jobs)}")

    out = []
    for j, s in enumerate(steps):
        s = dict(s)
        r = results.get(j + 1)
        if r:
            s["start"] = _snap(float(r["start"]), cands[j]["S"], s["start"])
            s["done_at"] = _snap(float(r["done_at"]), cands[j]["D"], s["done_at"])
            s["done_clear"] = bool(r["done_clear"])
            if r.get("goal", "").strip():
                s["goal"] = r["goal"].strip()
        out.append(s)
    return normalize(out, duration)


def normalize(steps: List[dict], duration: float) -> List[dict]:
    """After refinement: keep order, make each segment loop from its start through its done frame.
    end = next step's start (no gaps to jump over), but never before done_at + 1 s."""
    steps = sorted(steps, key=lambda s: s["start"])
    for i, s in enumerate(steps):
        if i and s["start"] < steps[i - 1]["done_at"]:
            s["start"] = steps[i - 1]["done_at"]
    for i, s in enumerate(steps):
        nxt = steps[i + 1]["start"] if i + 1 < len(steps) else None
        end = s["end"] if nxt is None else (nxt if nxt - s["end"] < 6 else s["end"])
        end = max(end, s["done_at"] + 1.0)
        if nxt is not None:
            end = min(end, max(nxt, s["done_at"] + 1.0))
        s["end"] = round(min(end, duration), 1)
        s["start"] = round(s["start"], 1)
        s["done_at"] = round(min(max(s["done_at"], s["start"]), s["end"]), 1)
        if nxt is not None and s["end"] > nxt:  # done frame sits right at the boundary
            steps[i + 1]["start"] = s["end"]
    return [s for s in steps if s["end"] - s["start"] >= 1.0]


def pick_ref_frames(step: dict, frames: List[Frame], video_id: str) -> List[str]:
    """Start / mid-fold / completed frames for one step. Check uses the last one, which is the
    clearest finished frame picked in pass 2."""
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


def build_steps(url: str, vid: str, force_download: bool = False) -> Tuple[List[dict], List[Frame], dict]:
    """Everything except saving. Returns refined step dicts (with ref_frames), frames, meta."""
    d = work_dir(vid)
    set_progress(vid, "download", "Downloading video")
    video, meta = fetch_video(url, d)
    set_progress(vid, "frames", "Extracting frames")
    frames = extract_frames(video, d)
    duration = meta.get("duration") or frames[-1][0]
    set_progress(vid, "segment", "Finding steps")
    captions = read_captions(d)
    rough = segment_steps(frames, meta, captions, read_hints(d))
    set_progress(vid, "segment", f"Checking long steps ({len(rough)} found)")
    rough = split_long_steps(rough, frames, duration, captions)
    set_progress(vid, "refine", f"Refining {len(rough)} steps")
    steps = refine_steps(rough, frames, duration,
                         on_progress=lambda x: set_progress(vid, "refine", f"Refining {len(rough)} steps ({x})"))
    for s in steps:
        s["ref_frames"] = pick_ref_frames(s, frames, vid)
    return steps, frames, meta


# 5 ---------------------------------------------------------------------------
def save(t: Tutorial) -> Path:
    p = work_dir(t.id) / "tutorial.json"
    p.write_text(t.model_dump_json(indent=2), encoding="utf-8")
    return p


def load_cached(video_id: str):
    p = config.TUTORIAL_DIR / video_id / "tutorial.json"
    if p.exists():
        return Tutorial.model_validate_json(p.read_text(encoding="utf-8"))
    # A portable, previously analyzed example restored from the committed report.
    # Keep machine-local fresh analysis ahead of this bundled fallback.
    bundled = config.SAMPLE_DIR / "analyzed" / video_id / "tutorial.json"
    if bundled.exists():
        return Tutorial.model_validate_json(bundled.read_text(encoding="utf-8"))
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
            set_progress(vid, "done", f"{len(cached.steps)} steps")
            return cached
    if config.MOCK:
        return load_sample(url)
    try:
        steps, _, meta = build_steps(url, vid)
    except Exception as e:
        set_progress(vid, "error", str(e)[:200])
        raise
    t = Tutorial(
        id=vid, source=Source(url=url, video_id=vid, **meta), created_by="pipeline",
        steps=[Step(index=i + 1, title=s["title"], goal=s["goal"], start=s["start"], end=s["end"],
                    ref_frames=s["ref_frames"]) for i, s in enumerate(steps)],
    )
    save(t)
    set_progress(vid, "done", f"{len(steps)} steps")
    return t
