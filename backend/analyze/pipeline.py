"""Analyze: YouTube link -> Tutorial (steps with time ranges + reference frames).

Owner: 영상 분석 (현지)

Pipeline
  1. fetch_video      yt-dlp downloads a low-res copy (+ audio, captions, chapters, description)
     transcribe        speech in the audio is transcribed with timestamps and used like captions
  2. extract_frames   FFmpeg samples 1 frame per second with timestamps
  3. segment_steps    pass 1: GPT sees up to 120 frames (+ hints) and proposes steps
     read_screen_text  on-screen instruction text is read from frames and used like captions
     split_long_steps  steps over 20 s get a dense second look and are split at each new shape
     fill_gaps         stretches between steps get a dense look for folds the first pass skipped
  4. refine_steps     pass 2: GPT re-checks every 1 s frame around each step's start and
                      finish, picks the clearest "done" frame and rewrites the goal to match it
  5. pick_ref_frames  start / mid-fold / completed frame for each step
  6. save             data/tutorials/<video_id>/tutorial.json

progress(video_id) reports which stage is running, for the UI.

MOCK mode (no API key) skips all of this and returns the sample tutorial.
"""
import base64
import json
import os
import math
import re
import shutil
import statistics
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

# Pass 1 frame budget. Low detail images are ~85 tokens each. 360 keeps 1 frame per second for videos up to
# 6 minutes, so short moves like fold-and-unfold are not skipped between sampled frames.
MAX_FRAMES = 360
# Speech segments the transcriber is unsure about (music, noise) are dropped.
MAX_NO_SPEECH = 0.6
MIN_AVG_LOGPROB = -1.0
MIN_STEP_SEC = 3.0
# Pass 2: frames (1 per second) looked at around each step's start and finish, steps per model call.
START_WINDOW = (-5, 3)
DONE_WINDOW = (-5, 7)   # reaches past the finish: presenters often lift their hands right after a fold
MAX_CANDIDATES = 8
MAX_DONE_CANDIDATES = 10
DONE_DETAIL = "high"    # done candidates at full 512 px so the model can see how much hands cover
REFINE_CHUNK = 4
# Pass 1.5: steps longer than this get a dense second look and are split if they hide several shapes.
SPLIT_OVER_SEC = 12.0   # steps longer than this get a second, denser look (rule itself is 30 s max; 12/12: the
                        # first pass lumps pairs of folds such as both corners into 15-25 s steps)
SPLIT_MAX_FRAMES = 40
# Gaps between steps longer than this get a dense look for skipped folds (often fold-and-unfold creases).
GAP_OVER_SEC = 6.0
# On-screen text: frames every SCREEN_TEXT_EVERY s, SCREEN_TEXT_BATCH frames per model call.
SCREEN_TEXT_EVERY = 2.0
SCREEN_TEXT_BATCH = 60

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


def youtube_cookies_file() -> Optional[Path]:
    """Cookies for yt-dlp, only if the server owner set them (never committed):
    YOUTUBE_COOKIES_FILE = path to a cookies.txt, or YOUTUBE_COOKIES = its text (a Render secret)."""
    import os
    path = os.environ.get("YOUTUBE_COOKIES_FILE")
    if path and Path(path).exists():
        return Path(path)
    text = os.environ.get("YOUTUBE_COOKIES")
    if text:
        p = config.TUTORIAL_DIR / ".youtube_cookies.txt"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
        return p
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
    import yt_dlp

    base = {"quiet": True, "noprogress": True, "noplaylist": True, "ffmpeg_location": ffmpeg_exe(),
            "outtmpl": str(out_dir / "video.%(ext)s")}
    if js_runtimes():
        base["js_runtimes"] = js_runtimes()
    cookies = youtube_cookies_file()
    if cookies:
        base["cookiefile"] = str(cookies)

    if existing and hints_p.exists():
        h = json.loads(hints_p.read_text(encoding="utf-8"))
        if h.get("duration"):
            fetch_audio(url, out_dir, base)
            return existing[0], {"title": h.get("title"), "duration": h.get("duration")}

    fmt = {"format": "bv*[height<=480][ext=mp4]/b[height<=480]/b"}
    try:
        with yt_dlp.YoutubeDL({**base, **fmt}) as ydl:
            info = ydl.extract_info(url, download=True)
            path = Path(ydl.prepare_filename(info))
    except Exception as e:
        if "not a bot" not in str(e) and "Sign in" not in str(e):
            raise
        # YouTube often asks servers (Render) to sign in. Other players sometimes still work.
        base = {**base, "extractor_args": {"youtube": {"player_client": ["tv", "web_safari", "mweb"]}}}
        try:
            with yt_dlp.YoutubeDL({**base, **fmt}) as ydl:
                info = ydl.extract_info(url, download=True)
                path = Path(ydl.prepare_filename(info))
        except Exception:
            raise RuntimeError(
                "YouTube blocked the download from this server. Analyze this video on a laptop "
                "(local server), or add YouTube cookies to the server (YOUTUBE_COOKIES).") from e
    fetch_audio(url, out_dir, base)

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


def audio_file(out_dir: Path) -> Optional[Path]:
    files = [p for p in out_dir.glob("audio.*") if p.suffix in (".m4a", ".webm", ".mp3", ".opus", ".ogg")]
    return files[0] if files else None


def fetch_audio(url: str, out_dir: Path, base: dict) -> Optional[Path]:
    """The video download is video-only, so the sound track is fetched separately (small, low bitrate).
    Optional: a failure just means no transcript."""
    if audio_file(out_dir):
        return audio_file(out_dir)
    import yt_dlp
    try:
        opts = {**base, "outtmpl": str(out_dir / "audio.%(ext)s"), "ignoreerrors": True,
                "format": "ba[ext=m4a][abr<=96]/ba[ext=m4a]/ba[abr<=96]/ba"}
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.extract_info(url, download=True)
    except Exception as e:
        print(f"[analyze] audio download failed: {e}")
    return audio_file(out_dir)


def transcribe(out_dir: Path) -> List[Tuple[float, str]]:
    """Speech in the tutorial with timestamps, cached in transcript.json. Music and noise are filtered out
    by the transcriber's own confidence, so music-only videos give an empty list."""
    cache = out_dir / "transcript.json"
    if cache.exists():
        return [tuple(x) for x in json.loads(cache.read_text(encoding="utf-8"))]
    audio = audio_file(out_dir)
    if not audio or audio.stat().st_size > 24 * 1024 * 1024:
        return []
    from openai import OpenAI

    client = OpenAI(api_key=config.OPENAI_API_KEY)
    with audio.open("rb") as f:
        res = client.audio.transcriptions.create(model=config.TRANSCRIBE_MODEL, file=f,
                                                 response_format="verbose_json",
                                                 timestamp_granularities=["segment"])
    segs = getattr(res, "segments", None) or []
    out: List[Tuple[float, str]] = []
    for sg in segs:
        g = sg if isinstance(sg, dict) else sg.model_dump()
        text = (g.get("text") or "").strip()
        if not text or g.get("no_speech_prob", 0) > MAX_NO_SPEECH or g.get("avg_logprob", 0) < MIN_AVG_LOGPROB:
            continue
        out.append((round(float(g.get("start", 0)), 1), text))
    cache.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return out


def useful_speech(speech: List[Tuple[float, str]]) -> List[Tuple[float, str]]:
    """The transcriber invents short lines over music ("So", "You", "Thanks for watching",
    "チャンネル登録をお願いいたします"). Keep only lines with a few words, and only if the video really talks."""
    keep = [(t, x) for t, x in speech if len(re.findall(r"\w+", x)) >= 3]
    words = sum(len(re.findall(r"\w+", x)) for _, x in keep)
    return keep if words >= 30 else []


def useful_captions(caps: List[Tuple[float, str]]) -> List[Tuple[float, str]]:
    """Auto captions of music-only videos are junk ("[music] Heat. Heat."). Drop tags, and drop the whole
    track if it hardly has any real words."""
    caps = [(t, re.sub(r"\[[^\]]*\]|&gt;&gt;", "", x).strip()) for t, x in caps]
    caps = [(t, x) for t, x in caps if len(x) > 2]
    words = {w for _, x in caps for w in re.findall(r"[a-zA-Z가-힣]{3,}", x.lower())}
    return caps if len(words) >= 8 else []


def read_captions(out_dir: Path) -> List[Tuple[float, str]]:
    """Parse the first .vtt file yt-dlp saved into [(start_sec, text), ...]."""
    files = sorted(out_dir.glob("video*.vtt"))
    if not files:
        return []
    # Several tracks can exist (e.g. auto "en-orig" music tags and the author's real "en" captions): keep the
    # one with the most usable lines.
    tracks = [_parse_vtt(f) for f in files]
    return max(tracks, key=lambda c: (len(useful_captions(c)), len(c)))


def _parse_vtt(path: Path) -> List[Tuple[float, str]]:
    lines, out, t = path.read_text(encoding="utf-8", errors="ignore").splitlines(), [], None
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
ACTIONS_SCHEMA = {
    "type": "array",
    "items": {
        "type": "object",
        "additionalProperties": False,
        "required": ["t", "text"],
        "properties": {"t": {"type": "number"}, "text": {"type": "string"}},
    },
}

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
                "required": ["title", "goal", "start", "end", "done_at", "flip_only", "orientation_matters",
                             "actions"],
                "properties": {
                    "title": {"type": "string"},
                    "goal": {"type": "string"},
                    "start": {"type": "number"},
                    "end": {"type": "number"},
                    "done_at": {"type": "number"},
                    "flip_only": {"type": "boolean"},
                    "orientation_matters": {"type": "boolean"},
                    "actions": ACTIONS_SCHEMA,
                },
            },
        }
    },
}

STEP_RULES = """Step rules (the app loops each step's part of the video until the user's paper matches the step's
finished photo, then moves on; so a step must end in a shape a photo can tell apart from the step before):
1. Range: the first step starts at the first fold of the fresh, flat sheet. Before that is intro (showing the
   finished model, the paper, its size, cutting, picking the paper up, turning it to start). After the model is
   finished is outro. Neither has steps or actions.
2. Guide creases: a fold that is opened again soon after (fold, press, unfold) leaves only a line that a photo
   cannot show. So EACH such fold is its own step, finished while it is still folded (done_at = hands pressing
   the folded paper), and the unfold is the FIRST action of the next step. Two guide creases in a row (e.g. one
   diagonal, then the other; one corner, then the other) are two steps.
3. A pair done back to back on the same end and kept folded (both top corners to the center, both flaps, the two
   front legs) is ONE step: a photo halfway is not a place anyone stops.
4. The same fold done again on the OTHER end or the other face (top corners, then bottom corners; front legs,
   then back legs; after turning over) is a NEW step.
5. A collapse, squash or "push the sides in" is one step even if it takes several hand moves.
6. Turning over or rotating is never a step on its own: it is the first action of the next step.
7. Pressing, flattening, sharpening, adjusting, checking, holding up to show: not actions, not steps.
8. Length: steps are usually 6-25 s. A step over 30 s almost always hides a guide crease or a second end.
9. List every action once, in order, with the second it starts. A fold that is redone or adjusted is still one
   action. Never list the same action twice in a row."""


LABEL_RULES = """Labels (the app shows them as buttons next to a small photo, so they must be short):
- action text: start with a verb, 3-6 words, one move only. Good: "Fold one top corner over", "Unfold",
  "Turn over", "Fold the front legs out". Bad: "Fold the upper-left corner inward along the guide line so the
  edges meet" (too long), "Press the crease firmly" (tidying is not an action).
- step title: 2-6 words, verb first, names the new shape or the fold. No colors (users fold any color):
  say "front side" / "back side"."""


SEGMENT_PROMPT = """You turn a hands-on video tutorial (e.g. origami) into a guide a beginner can follow.
The guide has two layers:
- steps (checkpoints): the paper reaches a shape the app can photograph and compare with the tutorial.
- actions inside each step: every single thing the hands do, in order, with its time, so nothing is skipped.

Video title: {title}
Duration: {duration} seconds
You get frames sampled every {interval:.1f} s, each labeled with its timestamp{hint_note}.
Use chapters, captions, on-screen text, instruction diagrams (dashed fold lines, arrows), speech and the
description as hints for where actions are and what they are called, but trust the frames for exact times.
Hints marked "(creator's step diagram, new step starts here)" are where the video's own corner diagram seems
to change (found automatically from pixels: most are right, a few may be extra or missing). There the creator
starts a new step, and the text says what that diagram tells the viewer to fold. Start a step at each of them
(at the frame where the hands begin that fold) and use the diagram text to name the actions. A creator's
diagram is only the LEAST you split: one diagram often draws several folds at once (one arrow per fold, e.g.
both corners, or a fold-and-unfold on each side). Our steps are finer than the creator's: apply the rules
below inside each creator's step, so it usually becomes two or more of our steps. Ignore ones in the intro
or outro.
{motion_note}
For each step, in order:
- title: short label for the checkpoint, 2-6 words, starting with a verb (see Labels at the end)
- goal: what the paper looks like when the step is finished, checkable from a photo of the user's paper.
  Write it so it stays true if the paper is rotated, mirrored left-right, or turned over: describe the outline,
  how many creases there are and how they meet, which edges or points touch, and the flaps, not "left", "right",
  "top" or "bottom". Do not describe the action or the hands. Never name the paper's colors: users fold
  with any color. Say "front side" / "back side" (the side up at the start is the front) instead.
- start, end: seconds where the step begins and ends in the video
- done_at: a moment inside [start, end] where the finished shape is clearly visible and hands cover it least
- flip_only: true ONLY if nothing is folded, creased or unfolded in this step (only turned over, rotated, shown)
- orientation_matters: true only if the video says or shows that the paper must face a certain way or that a
  particular side or colored edge must be in a particular place for the next steps. Otherwise false.
- actions: every action in this step, in order: t = second it starts, text = a short label (see Labels).
  Include every fold, every fold-and-unfold, every turn-over and rotation, every squash or collapse.

- Steps must not overlap and must be in time order. Each step at least {min_step:.0f} s."""
SEGMENT_PROMPT += "\n" + STEP_RULES + "\n" + LABEL_RULES

SPLIT_PROMPT = """One step of a paper-folding tutorial was marked as a single step, but it is long ({length:.0f} s),
so it may contain several shape changes. Frames from this part of the video are below, about {interval:.1f} s apart.

Step as marked: "{title}" ({start:.0f}s-{end:.0f}s). Finished state: {goal}
Paper at the start of this part: {prev_goal}

Split it into sub-steps where the paper reaches a new stable shape worth checking from a photo. If it really is
one shape, return exactly one sub-step covering the whole range. Each sub-step should be 30 s or shorter
unless it is a single action. Make a new sub-step at every shape a photo can tell apart.
Apply the step rules below; the first pass usually misses guide creases (rule 2) and second ends (rule 4).
Whatever you decide about sub-steps, list every action the hands do (every fold, fold-and-unfold, turn-over,
squash) in the sub-step it belongs to, with its start time. Checking, flattening and
adjusting are not actions. Write goals that stay true if the paper is rotated, mirrored or turned over.
Use the same fields as before (title, goal, start, end, done_at, flip_only, orientation_matters, actions).
Times must stay within {start:.0f}-{end:.0f} s.
""" + STEP_RULES + "\n" + LABEL_RULES

GAP_PROMPT = """Between two steps of a paper-folding tutorial there is a stretch ({start:.0f}s-{end:.0f}s) that was not
assigned to any step. Frames from it are below, about {interval:.1f} s apart.

Paper before this stretch: {prev_goal}
Next step after this stretch: "{next_title}"

Does the paper get folded, creased or unfolded in this stretch? Fold-and-unfold to make a crease counts even if
the paper looks flat again afterwards: look at the hands and for new crease lines. Turning over, talking,
showing or adjusting alone does not count.
If this stretch is at the start of the video, unfolding or showing a finished model, materials and cutting or
preparing the paper are intro, not folding: only folds of the fresh sheet that the tutorial goes on to use count.
Return the folding here as steps with the same fields as before (title, goal, start, end, done_at, flip_only,
orientation_matters, actions), listing every action, times within {start:.0f}-{end:.0f} s.
Return an empty list if nothing is folded here.
""" + STEP_RULES + "\n" + LABEL_RULES

SCREEN_TEXT_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["texts"],
    "properties": {
        "texts": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["t", "text"],
                "properties": {"t": {"type": "number"}, "text": {"type": "string"}},
            },
        }
    },
}

SCREEN_TEXT_PROMPT = """These are frames from a paper-folding tutorial, each labeled with its timestamp.
Transcribe on-screen text that tells the viewer what to do or names a step (e.g. "Fold in half", "Step 3",
"Valley fold"), keeping its language. Also describe instruction graphics drawn over the video, such as dashed
fold lines, arrows or small diagrams, as "(diagram) " followed by where the line or arrow is on the paper
(e.g. "(diagram) dashed line down the middle", "(diagram) X of dashed lines on the top square").
Ignore channel names, logos, watermarks, subscribe prompts and page numbers.
Return one entry per frame where such text or graphic first appears or changes: t is the frame timestamp.
Do not repeat the same entry for later frames. Return an empty list if there is none."""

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
                "required": ["index", "start", "done_at", "done_clear", "adds_change", "goal"],
                "properties": {
                    "index": {"type": "integer"},
                    "adds_change": {"type": "boolean"},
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
- done_at: the D timestamp that best shows THIS step's finished shape: EVERY action listed for the step is done
  (if the step folds both sides or both corners, both must be folded), the paper is still, and hands, fingers and
  shadows cover it least. Prefer a frame where the hands have moved away from the paper and the paper is large
  and fully in view, even if it is a few seconds later, as long as the next fold has not started yet.
  Never pick an end card, subscribe screen or a shot of the finished model being shown off away from the table.
  Never pick a frame where the next fold has already started, or where on-screen text hides the paper.
  The chosen frame must look clearly different from the previous step's finished state: if only one of two
  sides is folded yet, pick a later frame. Prefer the paper lying on the table over paper held up in the air,
  and a sharp frame over a blurred one. For a guide-crease fold (a fold opened again soon after), pick the moment it is still folded,
  not after it is opened again: an opened crease does not show in a photo.
  When the video's own corner diagram changes (hints marked creator's step diagram), the frames just before
  and just after that change are the best candidates: creators lift their hands to show the result right as
  the diagram moves on.
- done_clear: true if the finished shape of this step can be recognized in that frame (hands holding or touching
  the paper are fine). false if hands, motion blur or on-screen text hide the part that defines this step.
- adds_change: true if, at done_at, the paper has a new crease, fold, flap or outline compared with the previous
  step's finished state. false if the step only flattens, sharpens, adjusts, checks, turns over or moves
  the paper, or unfolds a fold made in the previous step. Such steps get merged into their neighbour.
- goal: rewrite the finished-state description so it matches exactly what the chosen done_at frame shows
  (outline shape, which edges or points meet, creases, flaps). 1-2 sentences, no hands, no actions.
  It must stay true if the paper is rotated, mirrored or turned over, so avoid left/right/top/bottom and colors
  unless the step's orientation matters.

Only use timestamps that appear in the frame labels."""


def _sample(frames: List[Frame], limit: int) -> List[Frame]:
    if len(frames) <= limit:
        return frames
    stride = len(frames) / limit
    return [frames[int(i * stride)] for i in range(limit)]


def _data_url(p: Path) -> str:
    return "data:image/jpeg;base64," + base64.b64encode(p.read_bytes()).decode()


def _call_model(content: list, schema: dict = SEGMENT_SCHEMA, name: str = "steps", model: Optional[str] = None) -> dict:
    """One structured-output call. Separate so tests can replace it."""
    from openai import OpenAI

    client = OpenAI(api_key=config.OPENAI_API_KEY)
    res = client.responses.create(
        model=model or config.ANALYZE_MODEL,
        input=[{"role": "user", "content": content}],
        text={"format": {"type": "json_schema", "name": name, "strict": True, "schema": schema}},
    )
    return json.loads(res.output_text)


def read_hints(out_dir: Path) -> dict:
    p = out_dir / "hints.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


# A worked example for the model (12/12): the answer key of another tutorial, split by the same step rules,
# with its finished photos. Never the video being analyzed.
EXAMPLE_VIDEOS = ["Vlb2udqPx-M", "Ff52KRmW3SU"]


def example_content(vid: str, with_photos: bool = True) -> list:
    if os.getenv("ANALYZE_EXAMPLE", "1") == "0":  # for A/B tests
        return []
    for ex in EXAMPLE_VIDEOS:
        if ex == vid:
            continue
        p = config.SAMPLE_DIR / "analyzed" / ex / "tutorial.json"
        if not p.exists():
            continue
        t = json.loads(p.read_text(encoding="utf-8"))
        lines = []
        for st in t["steps"]:
            acts = "; ".join(f"{a['t']:.1f}s {a['text']}" for a in st.get("actions") or [])
            lines.append(f"{st['index']}. [{st['start']:.1f}-{st['end']:.1f}s] {st['title']}  (actions: {acts})")
        out = [{"type": "input_text", "text":
                f"WORKED EXAMPLE (a different video, \"{t['source'].get('title', ex)}\", split by these rules; use it to "
                "learn how fine the steps are and how short the labels are, not its content):\n" + "\n".join(lines)}]
        if with_photos:
            out.append({"type": "input_text", "text": "Its finished photo for each step, in order:"})
            for st in t["steps"]:
                img = config.SAMPLE_DIR / "analyzed" / ex / f"step-{st['index']:02d}-c.jpg"
                if img.exists():
                    out.append({"type": "input_text", "text": f"example step {st['index']}: {st['title']}"})
                    out.append({"type": "input_image", "image_url": _data_url(img), "detail": "low"})
        out.append({"type": "input_text", "text": "END OF EXAMPLE. The video to analyze follows."})
        return out
    return []


def segment_steps(frames: List[Frame], meta: dict, captions: Optional[List[Tuple[float, str]]] = None,
                  hints: Optional[dict] = None, motion: Optional[List[Tuple[float, float]]] = None,
                  vid: str = "") -> List[dict]:
    """Pass 1: step boundaries and a checkable 'goal' per step from a sparse set of frames."""
    if not frames:
        raise ValueError("No frames to analyze")
    picked = _sample(frames, MAX_FRAMES)
    duration = meta.get("duration") or frames[-1][0]
    interval = duration / max(len(picked), 1)

    hints = hints or {}
    extra = [name for name, ok in (("chapters", hints.get("chapters")), ("captions, on-screen text and speech", captions),
                                   ("the video description", hints.get("description"))) if ok]
    hint_note = (", plus " + ", ".join(extra)) if extra else ""

    content = [{"type": "input_text", "text": SEGMENT_PROMPT.format(
        title=meta.get("title") or "unknown", duration=round(duration), interval=interval,
        hint_note=hint_note, min_step=MIN_STEP_SEC, motion_note=motion_note(motion))}]
    content += example_content(vid or meta.get("id") or "")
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

    raw = _call_model(content, SEGMENT_SCHEMA, "steps", config.SEGMENT_MODEL).get("steps", [])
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
            s["actions"] = (carry.get("actions") or []) + (s.get("actions") or [])
            carry = None
        if s.get("flip_only") is True:
            carry = s
            continue
        out.append(s)
    return out or steps


# Actions that only tidy the paper (press, flatten, sharpen, refine...). People do these without being told,
# so they are dropped unless the same line also moves the paper somewhere.
TIDY = re.compile(r"^\s*(?:(?:the |both |left |right )?hands? \w+|fingers \w+|"
                  r"the (?:fold|crease|paper|model|first side)(?: is| are)? \w+|(?:paper|model) (?:is|are) \w+|final \w+|make a final|continue \w+ing|"
                  r"press|flatten|smooth|sharpen|refine|reinforce|adjust|hold|pinch|settle|keep|tidy|neaten|"
                  r"crease (?:the fold |it )?(?:firmly|well|sharply)|strengthen|align)\b", re.I)
TIDY_WORD = re.compile(r"\b(press|flat|smooth|sharp|refin|reinforc|adjust|hold|held|pinch|settl|keep|tidy|"
                       r"firm|strength|align|release|inspect|shown|position|ready|lock|set)", re.I)
MOVES = re.compile(r"\b(inward|outward|upward|downward|up|down|toward|over|open\w*|unfold\w*|tuck\w*|squash\w*|"
                   r"folds|folding|collapse (?:the|it|along|into)|rotat\w+|turn\w*|lift\w*|swing|bring\w*|pull\w*|"
                   r"in half|other side|repeat\w*|center line|to the center)\b", re.I)
STATE = re.compile(r"^\s*(?:the )?(?:paper|model|first side)(?: is| are)? (?:shown|left|held)\b", re.I)


def is_tidy_action(text: str) -> bool:
    if STATE.match(text):  # "the paper is shown flat again": a state, not something to do
        return True
    m = TIDY.match(text)
    return bool(m) and bool(TIDY_WORD.search(m.group(0) + " " + text)) and not MOVES.search(text[m.end():])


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
        if re.match(r"^\s*no (fold|action|change)", s["title"], re.I):  # a model's "nothing happens here" note
            continue
        done_at = float(s.get("done_at", end))
        if not (start <= done_at <= end):
            done_at = max(start, end - 1.0)
        acts = sorted(({"t": round(float(a["t"]), 1), "text": a["text"].strip()} for a in s.get("actions") or []
                       if a.get("text", "").strip() and not is_tidy_action(a["text"])), key=lambda a: a["t"])
        out.append({"title": s["title"].strip(), "goal": s["goal"].strip(),
                    "start": round(start, 1), "end": round(end, 1), "done_at": round(done_at, 1),
                    "orientation_matters": bool(s.get("orientation_matters", False)), "actions": acts})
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
    subs = _call_model(content, SEGMENT_SCHEMA, "split", config.SEGMENT_MODEL).get("steps", [])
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


def read_screen_text(frames: List[Frame], out_dir: Path) -> List[Tuple[float, str]]:
    """On-screen instruction text (many tutorials have no captions but print each step on screen).
    Cached in screen_text.json. Returned in the same shape as captions."""
    cache = out_dir / "screen_text_v2.json"  # v2: also instruction diagrams
    if cache.exists():
        return [tuple(x) for x in json.loads(cache.read_text(encoding="utf-8"))]
    step = max(1, round(SCREEN_TEXT_EVERY))
    picked = frames[::step]
    batches = [picked[i:i + SCREEN_TEXT_BATCH] for i in range(0, len(picked), SCREEN_TEXT_BATCH)]

    def run(batch):
        content = [{"type": "input_text", "text": SCREEN_TEXT_PROMPT}]
        for t, p in batch:
            content.append({"type": "input_text", "text": f"t={t:.1f}s"})
            content.append({"type": "input_image", "image_url": _data_url(p), "detail": "low"})
        return _call_model(content, SCREEN_TEXT_SCHEMA, "screen_text").get("texts", [])

    found: List[Tuple[float, str]] = []
    with ThreadPoolExecutor(max_workers=4) as ex:
        for res in ex.map(run, batches):
            found.extend((float(x["t"]), x["text"].strip()) for x in res if x.get("text", "").strip())
    found.sort()
    out: List[Tuple[float, str]] = []
    for t, txt in found:
        if not out or out[-1][1] != txt:
            out.append((round(t, 1), txt))
    cache.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return out


# ---- The tutorial's own step diagrams (12/12, 현지) -------------------------------------------
# Many origami videos (e.g. Jo Nakashima) show a small diagram in a corner that changes at each of the
# creator's steps and draws the fold with arrows and dashed lines. A change of that diagram is the creator's
# own step boundary, and the diagram says what the hands do. Found from pixels (no model), then each new
# diagram is described once by the model from a full-resolution crop.
DIAGRAM_MIN_SIM = 0.35   # a corner whose drawn lines stay this similar frame to frame holds a diagram
DIAGRAM_CHANGE_SIM = 0.55


def _line_map(im):
    from PIL import ImageChops, ImageFilter
    g = im.convert("L")
    # thin dark lines on a lighter panel; hands behind a see-through panel stay soft
    return ImageChops.subtract(g.filter(ImageFilter.MaxFilter(5)), g).point(lambda v: 255 if v > 28 else 0)


def _count(m) -> float:
    from PIL import ImageStat
    return ImageStat.Stat(m).sum[0] / 255


def _line_sim(a, b) -> float:
    from PIL import ImageChops, ImageFilter
    na, nb = _count(a), _count(b)
    if na < 20 or nb < 20:
        return 0.0
    near_a, near_b = a.filter(ImageFilter.MaxFilter(3)), b.filter(ImageFilter.MaxFilter(3))
    return min(_count(ImageChops.darker(a, near_b)) / na, _count(ImageChops.darker(b, near_a)) / nb)


def diagram_changes(frames: List[Frame]) -> Tuple[Optional[Tuple[float, float, float, float]], List[float]]:
    """(corner box as fractions x0,y0,x1,y1, times the diagram changes) or (None, []) when there is none."""
    if len(frames) < 10:
        return None, []
    from PIL import Image
    W, H = Image.open(frames[0][1]).size
    corners = {"tr": (0.70, 0.0, 1.0, 0.6), "tl": (0.0, 0.0, 0.30, 0.6),
               "br": (0.70, 0.4, 1.0, 1.0), "bl": (0.0, 0.4, 0.30, 1.0)}
    best = None
    for box in corners.values():
        px = (int(box[0] * W), int(box[1] * H), int(box[2] * W), int(box[3] * H))
        L = [_line_map(Image.open(f).crop(px)) for _, f in frames]
        sims = [_line_sim(a, b) for a, b in zip(L, L[1:])]
        med = float(statistics.median(sims))
        if best is None or med > best[0]:
            best = (med, box, L)
    med, box, L = best
    if med < DIAGRAM_MIN_SIM:
        return None, []
    out, tmpl, low = [], L[0], 0
    for i in range(1, len(L)):
        sim = _line_sim(L[i], tmpl)
        if sim < DIAGRAM_CHANGE_SIM:
            low += 1
            # the new drawing must hold still for 3 frames (hands moving behind the panel do not)
            if low >= 3 and _line_sim(L[i], L[i - 1]) > DIAGRAM_CHANGE_SIM and _line_sim(L[i - 1], L[i - 2]) > DIAGRAM_CHANGE_SIM:
                out.append(frames[i - 2][0])
                tmpl, low = L[i], 0
        else:
            low = 0
            if sim > 0.8:
                tmpl = L[i]
    return box, out


DIAGRAM_PROMPT = """These are crops of the small instruction diagram a paper-folding tutorial shows in a corner of the video.
The diagram changes at each of the creator's own steps. For each crop (labeled with the time it appears), say in one
short sentence what fold it tells the viewer to do: read the arrows (direction of a fold, turn over, rotate), dashed
lines (valley folds), dash-dot lines (mountain folds) and the outline of the paper. If it only shows the result of
the previous fold with no arrow, say "shows the result: <shape>". Do not describe hands or the video around it.
Fold arrows are drawn as curves: a curved arrow means "fold this part over", the fold line itself is the straight
dashed line. Count the arrows: two arrows = two folds (say both, e.g. "fold both top corners to the center line").
An arrow that goes over and comes back means fold and unfold (a guide crease). Keep it to what is drawn; if a crop
is unclear or shows no diagram, say "unclear"."""


def describe_diagrams(out_dir: Path, box, times: List[float]) -> List[Tuple[float, str]]:
    """One sentence per diagram, read from full-resolution crops. Cached in diagrams.json."""
    cache = out_dir / "diagrams.json"
    if cache.exists():
        return [tuple(x) for x in json.loads(cache.read_text(encoding="utf-8"))]
    videos = [p for p in out_dir.glob("video.*") if p.suffix in (".mp4", ".webm", ".mkv")]
    if not videos or not times:
        return []
    crops = out_dir / "diagram_crops"
    crops.mkdir(exist_ok=True)
    x0, y0, x1, y1 = box
    content = [{"type": "input_text", "text": DIAGRAM_PROMPT}]
    for t in times:
        f = crops / f"d_{t:.1f}.jpg"
        if not f.exists():
            subprocess.run([ffmpeg_exe(), "-v", "error", "-y", "-ss", f"{t + 1.5:.2f}", "-i", str(videos[0]), "-frames:v", "1",
                            "-vf", f"crop=iw*{x1 - x0:.3f}:ih*{y1 - y0:.3f}:iw*{x0:.3f}:ih*{y0:.3f}", str(f)], check=False)
        if f.exists():
            content.append({"type": "input_text", "text": f"t={t:.1f}s"})
            content.append({"type": "input_image", "image_url": _data_url(f), "detail": "high"})
    res = _call_model(content, SCREEN_TEXT_SCHEMA, "diagrams", config.SEGMENT_MODEL).get("texts", [])
    out = sorted((round(float(x["t"]), 1), x["text"].strip()) for x in res if x.get("text", "").strip())
    cache.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return out


def merge_hints(captions: List[Tuple[float, str]], screen: List[Tuple[float, str]],
                speech: Optional[List[Tuple[float, str]]] = None) -> List[Tuple[float, str]]:
    """Captions, on-screen text and transcribed speech in one time-ordered list, tagged by source.
    When speech was transcribed, YouTube captions mostly repeat it, so only one of the two is kept."""
    speech = useful_speech(speech or [])
    caps = [] if speech else useful_captions(captions)
    return sorted([(t, f"(caption) {x}") for t, x in caps]
                  + [(t, f"(on screen) {x}") for t, x in screen]
                  + [(t, f"(speech) {x}") for t, x in speech])


def _fill_one(lo: float, hi: float, prev_goal: str, next_title: str, frames: List[Frame], captions) -> List[dict]:
    seg = [f for f in frames if lo <= f[0] <= hi]
    picked = _sample(seg, SPLIT_MAX_FRAMES)
    if len(picked) < 3:
        return []
    content = [{"type": "input_text", "text": GAP_PROMPT.format(
        start=lo, end=hi, interval=(hi - lo) / len(picked), prev_goal=prev_goal, next_title=next_title)}]
    if captions:
        cap = [f"[{t:.0f}s] {txt}" for t, txt in captions if lo - 2 <= t <= hi]
        if cap:
            content.append({"type": "input_text", "text": "Captions in this part:\n" + "\n".join(cap)[:4000]})
    for t, p in picked:
        content.append({"type": "input_text", "text": f"t={t:.1f}s"})
        content.append({"type": "input_image", "image_url": _data_url(p), "detail": "low"})
    subs = _call_model(content, SEGMENT_SCHEMA, "gap", config.SEGMENT_MODEL).get("steps", [])
    subs = [x for x in subs if lo - 1 <= x["start"] < hi and not x.get("flip_only")]
    for x in subs:
        x["start"], x["end"] = max(lo, float(x["start"])), min(hi, float(x["end"]))
    return subs


def fill_gaps(steps: List[dict], frames: List[Frame], duration: float, captions=None) -> List[dict]:
    """Pass 1.6: look at every unassigned stretch between steps for folds the first pass skipped.
    The stretch before the first step is included too (it may hold early creases, not just an intro)."""
    gaps = []
    for i, s in enumerate(steps):
        lo = steps[i - 1]["end"] if i else 0.0
        if s["start"] - lo > GAP_OVER_SEC:
            gaps.append((lo, s["start"], steps[i - 1]["goal"] if i else "flat unfolded paper", s["title"]))
    if not gaps:
        return steps
    added: List[dict] = []
    with ThreadPoolExecutor(max_workers=4) as ex:
        futs = [ex.submit(_fill_one, lo, hi, pg, nt, frames, captions) for lo, hi, pg, nt in gaps]
        for f in futs:
            try:
                added.extend(f.result())
            except Exception as e:  # keep the gap as it was
                print(f"[analyze] gap check failed: {e}")
    if not added:
        return steps
    return clean_steps(steps + added, duration)


# Hand motion -----------------------------------------------------------------
MOTION_SIZE = (96, 54)
MOTION_MIN_LEN = 2.0      # seconds; shorter wiggles are ignored
MOTION_PAUSE_Q = 0.35     # calmest 35% of seconds count as pauses


def motion_curve(frames: List[Frame]) -> List[Tuple[float, float]]:
    """Mean absolute difference between consecutive 1 s frames (small grayscale), per frame time."""
    from PIL import Image, ImageChops, ImageStat

    out, prev = [], None
    for t, p in frames:
        im = Image.open(p).convert("L").resize(MOTION_SIZE)
        if prev is not None:
            out.append((t, ImageStat.Stat(ImageChops.difference(im, prev)).mean[0]))
        prev = im
    return out


def motion_bursts(frames: List[Frame], out_dir: Optional[Path] = None) -> List[Tuple[float, float]]:
    """Stretches of hand activity between pauses. In tutorials the hands move almost all the time, so instead
    of looking for movement we look for pauses: seconds whose (3 s median-smoothed) change is in the calmest
    MOTION_PAUSE_Q of the video. Each stretch between two pauses is one candidate action.
    On the test videos this gives ~20 stretches per 4 min and every answer-key step overlaps one.
    Cached in motion.json next to the frames."""
    cache = out_dir / "motion.json" if out_dir else None
    if cache and cache.exists():
        return [tuple(x) for x in json.loads(cache.read_text(encoding="utf-8"))]
    curve = motion_curve(frames)
    if len(curve) < 3:
        return []
    vals = sorted(v for _, v in curve)
    thr = vals[int(len(vals) * MOTION_PAUSE_Q)]
    smooth = [(curve[i][0], sorted(v for _, v in curve[max(0, i - 1):i + 2])[len(curve[max(0, i - 1):i + 2]) // 2])
              for i in range(len(curve))]
    res: List[Tuple[float, float]] = []
    cur = None
    for t, v in smooth + [(smooth[-1][0] + 1, -1.0)]:
        if v > thr:
            cur = [t - 1.0, t] if cur is None else [cur[0], t]
        else:
            if cur and cur[1] - cur[0] >= MOTION_MIN_LEN:
                res.append((round(cur[0], 1), round(cur[1], 1)))
            cur = None
    if cache:
        cache.write_text(json.dumps(res), encoding="utf-8")
    return res


def motion_note(motion: Optional[List[Tuple[float, float]]]) -> str:
    if not motion:
        return ""
    spans = ", ".join(f"{a:.0f}-{b:.0f}s" for a, b in motion)[:3000]
    return ("Hand activity between pauses, measured from frame differences: " + spans +
            ". Every span inside a step usually holds at least one action; account for each one or skip it only "
            "if it is clearly just adjusting, talking with the hands, or showing the paper.\n")


COVER_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["items"],
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["id", "is_action", "t", "text"],
                "properties": {"id": {"type": "integer"}, "is_action": {"type": "boolean"},
                               "t": {"type": "number"}, "text": {"type": "string"}},
            },
        }
    },
}

COVER_PROMPT = """Below are short stretches of a paper-folding tutorial where the hands were moving but the written
guide lists no action. Each stretch has an id, the step it belongs to, and frames 1 second apart.
For each id: is_action = true if the paper gets folded, creased, unfolded, turned over, rotated, squashed or
collapsed in this stretch (a fold-and-unfold counts even if the paper looks flat again). Then t = the second the
action starts and text = a short button label: verb first, 3-6 words (e.g. "Fold one top corner over"). is_action = false if the hands only adjust,
flatten, sharpen, hold, point or show the paper; then t = 0 and text = ""."""

COVER_MAX_PER_CALL = 6


def cover_motion(steps: List[dict], motion: List[Tuple[float, float]], frames: List[Frame],
                 captions=None) -> Tuple[List[dict], int]:
    """Safety net: every hand-motion burst inside a step should have an action near it. Bursts without one
    are shown to the model with 1 s frames; real actions it finds are added to that step."""
    todo = []
    for a, b in motion:
        mid = (a + b) / 2
        k = next((i for i, s in enumerate(steps) if s["start"] <= mid < s["end"]), None)
        if k is None:
            continue
        acts = steps[k].get("actions") or []
        if any(a - 2 <= x["t"] <= b + 1 for x in acts):
            continue
        todo.append((len(todo), k, a, b))
    if not todo:
        return steps, 0

    def run(batch):
        content = [{"type": "input_text", "text": COVER_PROMPT}]
        for i, k, a, b in batch:
            s = steps[k]
            content.append({"type": "input_text", "text": f"\n=== id {i}: {a:.0f}-{b:.0f}s, in step '{s['title']}'"
                            f" (listed actions: {'; '.join(x['text'] for x in s.get('actions') or []) or 'none'})"})
            if captions:
                cap = [f"[{t:.0f}s] {x}" for t, x in captions if a - 3 <= t <= b + 1]
                if cap:
                    content.append({"type": "input_text", "text": "hints: " + " | ".join(cap)[:600]})
            for t, p in _window(frames, a - 1, b + 1, 8):
                content.append({"type": "input_text", "text": f"id {i} t={t:.1f}s"})
                content.append({"type": "input_image", "image_url": _data_url(p), "detail": "low"})
        return _call_model(content, COVER_SCHEMA, "cover").get("items", [])

    found = {}
    batches = [todo[i:i + COVER_MAX_PER_CALL] for i in range(0, len(todo), COVER_MAX_PER_CALL)]
    with ThreadPoolExecutor(max_workers=4) as ex:
        for fut in [ex.submit(run, b) for b in batches]:
            try:
                for r in fut.result():
                    found[int(r["id"])] = r
            except Exception as e:  # keep the guide as it was
                print(f"[analyze] motion check failed: {e}")
    added = 0
    steps = [dict(s, actions=list(s.get("actions") or [])) for s in steps]
    for i, k, a, b in todo:
        r = found.get(i)
        if not r or not r.get("is_action") or not r.get("text", "").strip():
            continue
        t = float(r["t"]) if a - 2 <= float(r["t"]) <= b + 1 else a
        steps[k]["actions"].append({"t": round(t, 1), "text": r["text"].strip()})
        steps[k]["actions"].sort(key=lambda x: x["t"])
        added += 1
    return steps, added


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
        acts = [a["t"] for a in s.get("actions") or [] if isinstance(a.get("t"), (int, float))]
        # Done candidates start after the step's last action, so a frame from the middle of the step
        # (one corner folded of a "both corners" step, seen 12/12) cannot be picked as finished.
        lo = max(s["start"] + 1, s["done_at"] + DONE_WINDOW[0], (max(acts) + ACTION_TAIL_SEC) if acts else 0)
        if i + 1 == len(steps) and acts:
            next_start = min(next_start, max(acts) + LAST_STEP_TAIL_SEC)
        hi = min(next_start + 2, max(s["done_at"], lo) + DONE_WINDOW[1])
        D = _window(frames, min(lo, hi - 1), hi, MAX_DONE_CANDIDATES)
        out.append({"S": S, "D": D})
    return out


def _refine_chunk(chunk: List[Tuple[int, dict, Optional[dict], dict]]) -> Dict[int, dict]:
    content = [{"type": "input_text", "text": REFINE_PROMPT}]
    for idx, s, prev, cand in chunk:
        content.append({"type": "input_text", "text":
            f"\n=== Step {idx}: {s['title']}\nFinished state: {s['goal']}\n"
            f"Previous step finished state: {prev['goal'] if prev else 'flat unfolded paper'}\n"
            f"Actions in this step: " + "; ".join(f"{a['t']:.0f}s {a['text']}" for a in s.get("actions") or [])})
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
            s["adds_change"] = bool(r.get("adds_change", True))
            if r.get("goal", "").strip():
                s["goal"] = r["goal"].strip()
        out.append(s)
    return normalize(merge_filler(out), duration)


# Titles of steps that change nothing a camera could check. A fallback for when refinement did not run.
FILLER = re.compile(r"^\s*(sharpen|flatten|adjust|finish|shape|check|smooth|press|tidy|refine|neaten|secure|"
                    r"set|align|reinforce|crease (it|well|firmly)|"
                    r"move|orient|turn( the model)? over$|flip( the paper)? over$)", re.I)


def merge_filler(steps: List[dict]) -> List[dict]:
    """Fold steps that add no new crease or shape into their neighbour: into the previous step (its video
    segment then runs through the tidying and its done frame is the tidier one), or, for a filler first step,
    into the next one. Keeps at least one step."""
    out: List[dict] = []
    carry = None
    for s in steps:
        s = dict(s)
        # The model's own adds_change flag was tried and merged real folds too often; only titles decide.
        filler = bool(FILLER.match(s["title"]))
        if carry is not None:
            s["start"] = carry["start"]
            s["actions"] = (carry.get("actions") or []) + (s.get("actions") or [])
            carry = None
        if filler and out:
            prev = out[-1]
            prev["end"] = s["end"]
            prev["actions"] = (prev.get("actions") or []) + (s.get("actions") or [])
            if s.get("done_clear", True) or not prev.get("done_clear", True):
                prev["done_at"] = s["done_at"]
            continue
        if filler and not out:
            carry = s
            continue
        out.append(s)
    return out or steps


DONE_TAIL_SEC = 0.5   # a segment ends this long after its done frame (1 s already shows the next fold starting)
ACTION_TAIL_SEC = 1.0  # the done frame is at least this long after the step's last action starts
LAST_STEP_TAIL_SEC = 8.0  # the last done frame is at most this long after the last action starts
MAX_GAP_SEC = 3.0      # a longer stretch between two steps is folded into the next step instead of being skipped


TITLE_TAIL_WORDS = {"the", "a", "an", "to", "of", "along", "and", "with", "into", "so", "at", "on", "in",
                    "for", "by", "from", "as", "that", "its", "their", "your", "until", "toward", "towards"}


def short_title(text: str, max_words: int = 8) -> str:
    """A step title from an action sentence: first clause, at most max_words, never ending on
    'the' / 'along' / ... (seen 12/11: 'Fold the right side corner inward along the')."""
    clause = re.split(r"[;,.:(]| so | then | until | while | so that | to form | to make | along | keeping | leaving | by | and press| and crease| and flatten",
                      text.strip())[0].strip() or text.strip()
    words = clause.split()[:max_words]
    while len(words) > 2 and words[-1].lower().strip(".,;:") in TITLE_TAIL_WORDS:
        words.pop()
    return " ".join(words).rstrip(".,;:-")


def normalize(steps: List[dict], duration: float) -> List[dict]:
    """After refinement: keep order, make each segment loop from its start to 1 s after its done frame.
    The loop stops at the done moment so the user does not copy the start of the next fold."""
    steps = sorted(steps, key=lambda s: s["start"])
    # A done frame picked before the step's own last action (seen 12/11: a 2.5 s step whose last two
    # actions ran past its end) is moved to just after that action, but not into the next step.
    for i, s in enumerate(steps):
        acts = [a["t"] for a in s.get("actions") or [] if isinstance(a.get("t"), (int, float))]
        if acts and s["done_at"] < max(acts):
            limit = steps[i + 1]["start"] if i + 1 < len(steps) else duration
            s["done_at"] = max(s["done_at"], min(max(acts) + ACTION_TAIL_SEC, limit))
    # The last step ends at the finished model, not at the video's end card (seen 12/11: the frog's
    # last step ran into "Subscribe!", so the loop showed the outro and the done frame was the outro).
    if steps:
        last = steps[-1]
        acts = [a["t"] for a in last.get("actions") or [] if isinstance(a.get("t"), (int, float))]
        if acts:
            last["done_at"] = min(last["done_at"], max(acts) + LAST_STEP_TAIL_SEC)
    for i, s in enumerate(steps):
        if i and s["start"] < steps[i - 1]["done_at"]:
            s["start"] = steps[i - 1]["done_at"]
    for i, s in enumerate(steps):
        nxt = steps[i + 1]["start"] if i + 1 < len(steps) else None
        end = s["done_at"] + DONE_TAIL_SEC
        s["end"] = round(min(end, duration), 1)
        s["start"] = round(s["start"], 1)
        s["done_at"] = round(min(max(s["done_at"], s["start"]), s["end"]), 1)
        if nxt is not None and s["end"] > nxt:  # done frame sits right at the boundary
            steps[i + 1]["start"] = s["end"]
        # Video between two steps would never be shown once the guide moves on (seen 12/11: 23 s
        # skipped). Fold a long stretch into the next step.
        if nxt is not None and steps[i + 1]["start"] - s["end"] > MAX_GAP_SEC:
            steps[i + 1]["start"] = s["end"]
    # Short labels in code (12/12): the prompt asks for 3-6 word actions but runs still gave whole sentences.
    for s in steps:
        acts = []
        for a in s.get("actions") or []:
            a["text"] = short_title(drop_colors(a.get("text", "")), 6)
            # the same action listed twice in a row is one action (12/13: "Fold top points down" x2)
            if acts and acts[-1]["text"].lower() == a["text"].lower():
                continue
            acts.append(a)
        s["actions"] = acts
        title = short_title(drop_colors(s.get("title", "")), 6)
        if len(title.split()) < 2 and acts:  # "Fold" alone says nothing: use the step's main action
            title = next((a["text"] for a in acts if not TURN_RE.match(a["text"])), acts[0]["text"])
        s["title"] = title
    return [s for s in steps if s["end"] - s["start"] >= 1.0]


# Users fold with any paper, so labels never name colors (rule since 12/12; models still wrote
# "Fold yellow tips up" when the creator's paper was colored, 12/13).
COLOR_RE = re.compile(r"\b(?:(?:light|dark|pale|bright)[- ])?(?:yellow|green|red|blue|white|black|pink|orange|purple|"
                      r"brown|gr[ae]y|gold|silver|colou?red|light|dark)\b[- ]?", re.I)
TURN_RE = re.compile(r"^\s*(?:turn|flip|rotate)\b", re.I)


def drop_colors(text: str) -> str:
    out = re.sub(r"\s{2,}", " ", COLOR_RE.sub("", text)).strip()
    return out or text


def merge_turn_only(steps: List[dict]) -> List[dict]:
    """Rule 6 in code: a step whose actions are only turning over or rotating joins the next step."""
    out: List[dict] = []
    carry = None
    for s in steps:
        acts = s.get("actions") or []
        if acts and all(TURN_RE.match(a["text"]) for a in acts) and s is not steps[-1]:
            carry = (carry or []) + [s]
            continue
        if carry:
            s = dict(s, start=carry[0]["start"], actions=[a for c in carry for a in c.get("actions") or []] + list(acts))
            carry = None
        out.append(s)
    return out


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


INTRO_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["steps"],
    "properties": {
        "steps": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["index", "starts_folded", "intro"],
                "properties": {"index": {"type": "integer"}, "starts_folded": {"type": "boolean"},
                               "intro": {"type": "boolean"}},
            },
        }
    },
}

INTRO_PROMPT = """These are the first steps found in a paper-folding tutorial, each with frames from its part of the video.
For each step decide if it is intro rather than folding: showing or unfolding a finished model, showing the paper
or its size, cutting or preparing the paper. A step is NOT intro if the hands fold, crease or fold-and-unfold the
fresh sheet that the tutorial goes on to use, even a single guide crease.
starts_folded: in the first frames of the step, is the paper already a folded shape or model (not a flat sheet,
with or without crease lines)?
Return index, starts_folded and intro for every step given."""

INTRO_CHECK_STEPS = 2   # only the first steps can be intro


def drop_intro(steps: List[dict], frames: List[Frame]) -> List[dict]:
    """Step rule 1: steps start at the first fold. Pass 1 sometimes turns the opening (a finished model being
    unfolded, the paper being shown) into a step; ask once about the first steps and drop the intro ones."""
    head = steps[:INTRO_CHECK_STEPS]
    if not head:
        return steps
    content = [{"type": "input_text", "text": INTRO_PROMPT}]
    for i, s in enumerate(head):
        seg = _sample([f for f in frames if s["start"] <= f[0] <= s["end"]], 8)
        content.append({"type": "input_text", "text": f"Step {i}: \"{s.get('title', '')}\" "
                        f"({s['start']:.0f}s-{s['end']:.0f}s). {s.get('goal', '')}"})
        for t, p in seg:
            content.append({"type": "input_text", "text": f"t={t:.1f}s"})
            content.append({"type": "input_image", "image_url": _data_url(p), "detail": "low"})
    try:
        ans = _call_model(content, INTRO_SCHEMA, "intro").get("steps", [])
    except Exception as e:  # a failed check keeps the steps
        print(f"[analyze] intro check failed: {e}")
        return steps
    # Tutorials begin from a flat sheet, so an opening step that starts on a folded model is the finished
    # model being shown or opened: a direct visual check, steadier than the intro judgment alone.
    # starts_folded only counts for the first step: since 12/12 a guide-crease step ends folded, so the next
    # step starts folded by design (12/13: a frog video lost its first 48 s of creases this way).
    intro = {a["index"] for a in ans if a.get("intro") or (a.get("starts_folded") and a["index"] == 0)}
    # only a leading run of intro steps is dropped; folding never comes before the intro
    n = 0
    while n < len(head) and n in intro:
        n += 1
    return steps[n:] if n < len(steps) else steps


OUTRO_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["steps"],
    "properties": {
        "steps": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["index", "new_fold", "outro"],
                "properties": {"index": {"type": "integer"}, "new_fold": {"type": "boolean"},
                               "outro": {"type": "boolean"}},
            },
        }
    },
}

OUTRO_PROMPT = """These are the last steps found in a paper-folding tutorial, each with frames from its part of the video.
For each step decide if it is outro rather than folding. Outro: the model is already finished and the hands only
show it off, hold it up, turn it around to display it, play with it or test it (make a frog jump, flap wings, open a
box to show inside), pull or bend it into its display pose, or the video shows an end card, credits or a subscribe
screen. A step is NOT outro if the hands make a new fold or crease that stays in the finished model.
new_fold: in this step's frames, does the paper get a new fold that is still there at the end of the step?
Return index, new_fold and outro for every step given."""

OUTRO_CHECK_STEPS = 2   # only the last steps can be outro


def drop_outro(steps: List[dict], frames: List[Frame]) -> List[dict]:
    """Step rule 1, the other end (12/13): the last step sometimes is the finished model being played with
    (a frog made to jump). Ask once about the last steps and drop a trailing run of outro ones."""
    if len(steps) <= OUTRO_CHECK_STEPS:
        return steps
    tail = steps[-OUTRO_CHECK_STEPS:]
    content = [{"type": "input_text", "text": OUTRO_PROMPT}]
    for i, s in enumerate(tail):
        seg = _sample([f for f in frames if s["start"] <= f[0] <= s["end"]], 8)
        acts = "; ".join(a["text"] for a in s.get("actions") or [])
        content.append({"type": "input_text", "text": f"Step {i}: \"{s.get('title', '')}\" "
                        f"({s['start']:.0f}s-{s['end']:.0f}s). Actions: {acts}"})
        for t, p in seg:
            content.append({"type": "input_text", "text": f"t={t:.1f}s"})
            content.append({"type": "input_image", "image_url": _data_url(p), "detail": "low"})
    try:
        ans = _call_model(content, OUTRO_SCHEMA, "outro").get("steps", [])
    except Exception as e:  # a failed check keeps the steps
        print(f"[analyze] outro check failed: {e}")
        return steps
    outro = {a["index"] for a in ans if a.get("outro") and not a.get("new_fold")}
    n = 0  # only a trailing run is dropped; folding never comes after the outro
    while n < len(tail) and (len(tail) - 1 - n) in outro:
        n += 1
    return steps[:len(steps) - n] if n else steps


CUT_RE = re.compile(r"\b(cut|cutting|scissors|trim|tear (?:off|away)|excess)\b", re.I)


def drop_paper_prep(steps: List[dict]) -> List[dict]:
    """Rule 1 in code (12/13, crane video): making a square from A4 (fold a triangle, cut the strip off, open)
    is preparing the paper, not folding. Everything up to the last early cut step goes, plus an unfold right
    after it; the tutorial starts on the fresh square."""
    head = steps[:6]
    last = -1
    for i, s in enumerate(head):
        text = " ".join([s.get("title", "")] + [a["text"] for a in s.get("actions") or []])
        if CUT_RE.search(text):
            last = i
    if last < 0:
        return steps
    n = last + 1
    if n < len(steps):
        acts = steps[n].get("actions") or []
        if acts and all(UNFOLD_RE.match(a["text"]) or TURN_RE.match(a["text"]) for a in acts):
            n += 1
    return steps[n:] if n < len(steps) else steps


MAX_STEP_SEC = 30.0     # step rule 4 (12/12: 40 s steps felt long in pilot tests)
MAX_STEP_ACTIONS = 3    # a step with more actions is cut too (answer keys 12/12: 1-3 actions per step)

# Rule 3 in code (12/12): opening a fold again starts the next step, so the folded moment is the photo.
UNFOLD_RE = re.compile(r"^\s*(?:unfold|reopen|re-open|open (?:it|them|the \w+(?: \w+)?) (?:back|flat|out|up)|open (?:back|flat|out))\b", re.I)


def cut_at_unfolds(steps: List[dict]) -> List[dict]:
    """A step whose actions fold, then unfold, then go on is two steps: cut right before the unfold.
    Several unfolds in a row stay together; an unfold that is already the first action is not cut."""
    out = []
    for s in steps:
        acts = sorted(s.get("actions") or [], key=lambda a: a["t"])
        cuts = [a["t"] for i, a in enumerate(acts) if i and UNFOLD_RE.match(a["text"])
                and not UNFOLD_RE.match(acts[i - 1]["text"])
                and s["start"] + MIN_STEP_SEC <= a["t"] <= s["end"] - MIN_STEP_SEC]
        if not cuts:
            out.append(s)
            continue
        edges = [s["start"]] + cuts + [s["end"]]
        for i in range(len(edges) - 1):
            lo, hi = edges[i], edges[i + 1]
            last = i == len(edges) - 2
            part_acts = [a for a in acts if (lo <= a["t"] < hi) or (i == 0 and a["t"] < lo) or (last and a["t"] >= hi)]
            part = dict(s, start=lo, end=hi, actions=part_acts)
            if not last:
                text = part_acts[-1]["text"] if part_acts else s.get("title", "")
                part["title"] = short_title(text)
                part["goal"] = f"The paper while it is still folded: {text}"
                part["done_at"] = max(lo, hi - 1.0)
            out.append(part)
    return out


def merge_same_title(steps: List[dict]) -> List[dict]:
    """Neighbouring steps with the same title are one fold seen twice (12/12: "Fold top flap down" three
    times in a row on the heart). Keep one, with all actions and the later finish."""
    out: List[dict] = []
    key = lambda s: re.sub(r"[^a-z ]", "", (s.get("title") or "").lower()).strip()
    for s in steps:
        if out and key(s) and key(s) == key(out[-1]) and s["end"] - out[-1]["start"] <= MAX_STEP_SEC:
            prev = out[-1]
            seen = set()
            acts = []
            for a in (prev.get("actions") or []) + (s.get("actions") or []):
                k = (a["text"].lower(), round(a["t"]))
                if k not in seen:
                    seen.add(k)
                    acts.append(a)
            out[-1] = dict(prev, end=s["end"], done_at=s.get("done_at", s["end"]), goal=s.get("goal", prev.get("goal")),
                           actions=acts)
        else:
            out.append(s)
    return out


def enforce_max_len(steps: List[dict]) -> List[dict]:
    """Step rule 4 in code: a step longer than MAX_STEP_SEC with two or more actions is cut at action times,
    into as few parts as possible. A single-action step has nowhere to cut and stays. The earlier parts get a
    provisional goal; pass 2 rewrites every goal from its done frame."""
    out = []
    for s in steps:
        length = s["end"] - s["start"]
        acts = sorted(s.get("actions") or [], key=lambda a: a["t"])
        cuts_at = [a["t"] for a in acts[1:] if s["start"] + MIN_STEP_SEC < a["t"] < s["end"] - MIN_STEP_SEC]
        if (length <= MAX_STEP_SEC and len(acts) <= MAX_STEP_ACTIONS) or not cuts_at:
            out.append(s)
            continue
        k = max(math.ceil(length / MAX_STEP_SEC), math.ceil(len(acts) / MAX_STEP_ACTIONS))
        cuts = []
        for i in range(1, k):
            target = s["start"] + i * length / k
            c = min((t for t in cuts_at if t not in cuts), key=lambda t: abs(t - target), default=None)
            if c is not None:
                cuts.append(c)
        edges = [s["start"]] + sorted(cuts) + [s["end"]]
        for i in range(len(edges) - 1):
            lo, hi = edges[i], edges[i + 1]
            part_acts = [a for a in acts if lo <= a["t"] < hi] if i < len(edges) - 2 else [a for a in acts if a["t"] >= lo]
            last = i == len(edges) - 2
            part = dict(s, start=lo, end=hi, actions=part_acts)
            if not last:
                text = part_acts[-1]["text"] if part_acts else s.get("title", "")
                part["title"] = short_title(text)
                part["goal"] = f"The paper right after this action: {text}"
                part["done_at"] = max(lo, hi - 1.0)
                part["orientation_matters"] = s.get("orientation_matters", False) and i == 0
            out.append(part)
    return out


def segment_all(vid: str, d: Path, frames: List[Frame], meta: dict, duration: float,
                on_stage: Callable[[str], None] = lambda x: None, engine: Optional[str] = None,
                url: Optional[str] = None) -> Tuple[List[dict], dict]:
    """Every hint source, then pass 1 / 1.5 / 1.6. Returns rough steps and what each hint source gave."""
    on_stage("Reading on-screen text")
    try:
        screen = read_screen_text(frames, d)
    except Exception as e:  # text is only a hint
        print(f"[analyze] screen text failed: {e}")
        screen = []
    on_stage("Transcribing speech")
    try:
        speech = transcribe(d)
    except Exception as e:  # speech is only a hint
        print(f"[analyze] transcription failed: {e}")
        speech = []
    raw_caps = read_captions(d)
    captions = merge_hints(raw_caps, screen, speech)
    on_stage("Reading the tutorial's step diagrams")
    diagrams: List[Tuple[float, str]] = []
    try:
        box, changes = diagram_changes(frames)
        if box:
            described = dict(describe_diagrams(d, box, changes))
            diagrams = [(t, f"(creator's step diagram, new step starts here) {described.get(round(t, 1), '')}".strip())
                        for t in changes]
            captions = sorted(captions + diagrams)
    except Exception as e:  # diagrams are only a hint
        print(f"[analyze] diagram reading failed: {e}")
    info = {"captions": len(useful_captions(raw_caps)), "screen_text": len(screen), "speech": len(useful_speech(speech)),
            "audio": bool(audio_file(d)), "diagram_steps": len(diagrams)}
    on_stage("Finding hand motion")
    try:
        motion = motion_bursts(frames, d)
    except Exception as e:  # motion is only a safety net
        print(f"[analyze] motion detection failed: {e}")
        motion = []
    info["motion_bursts"] = len(motion)
    engine = engine or config.ANALYZE_ENGINE
    info["engine"] = engine

    def one_run() -> Tuple[List[dict], dict]:
        """Everything that asks a model to find steps. Model answers differ from run to run."""
        r = {}
        if engine == "gemini":
            from .gemini import segment_video
            raw = segment_video(url or f"https://www.youtube.com/watch?v={vid}", meta, duration, captions,
                                motion_note(motion))
            steps = clean_steps(merge_no_change(raw), duration)
            r["pass1"] = len(steps)
        else:
            steps = segment_steps(frames, meta, captions, read_hints(d), motion, vid=vid)
            r["pass1"] = len(steps)
            steps = split_long_steps(steps, frames, duration, captions)
            r["after_split"] = len(steps)
            steps = fill_gaps(steps, frames, duration, captions)
            r["after_gaps"] = len(steps)
        before = len(steps)
        steps = drop_intro(steps, frames)
        steps = drop_paper_prep(steps)
        steps = drop_outro(steps, frames)
        r["intro_outro_dropped"] = before - len(steps)
        return steps, r

    on_stage("Finding steps")
    rough, r_info = one_run()
    info.update(r_info)
    on_stage("Checking hand motion without an action")
    rough, added = cover_motion(rough, motion, frames, captions)
    info["actions_added_from_motion"] = added
    # After cover_motion, so actions it adds also count toward the cuts (12/12: a 31 s step ended with 7).
    rough = merge_turn_only(merge_same_title(enforce_max_len(cut_at_unfolds(rough))))
    info["after_max_len"] = len(rough)
    info["actions"] = sum(len(s.get("actions") or []) for s in rough)
    return rough, info


def build_steps(url: str, vid: str, force_download: bool = False) -> Tuple[List[dict], List[Frame], dict]:
    """Everything except saving. Returns refined step dicts (with ref_frames), frames, meta."""
    d = work_dir(vid)
    set_progress(vid, "download", "Downloading video")
    video, meta = fetch_video(url, d)
    set_progress(vid, "frames", "Extracting frames")
    frames = extract_frames(video, d)
    duration = meta.get("duration") or frames[-1][0]
    rough, _ = segment_all(vid, d, frames, meta, duration, lambda x: set_progress(vid, "segment", x))
    set_progress(vid, "refine", f"Refining {len(rough)} steps")
    steps = refine_steps(rough, frames, duration,
                         on_progress=lambda x: set_progress(vid, "refine", f"Refining {len(rough)} steps ({x})"))
    for s in steps:
        s["ref_frames"] = pick_ref_frames(s, frames, vid)
    return steps, frames, meta


# Tricky steps ----------------------------------------------------------------
# Steps that use a hard fold technique start slower in the app (professor's suggestion, 12/10).
# A fixed word rule over the step title and actions, so the same analysis always marks the same
# steps and the reason can be stated. On the two test videos it marks the steps the team named
# as the hard parts (frog waterbomb collapse; heart collapse and final tuck).
TRICKY_WORDS = ["collapse", "tuck", "insert", "reverse fold", "squash", "sink", "petal fold",
                "swivel", "crimp", "spread"]
_TRICKY_RE = re.compile(r"\b(" + "|".join(re.escape(w) for w in TRICKY_WORDS) + r")", re.I)


def mark_tricky(t: Tutorial) -> Tutorial:
    for s in t.steps:
        text = " ".join([s.title] + [a.text for a in s.actions])
        m = _TRICKY_RE.search(text)
        s.tricky = bool(m)
        s.tricky_reason = m.group(1).lower() if m else ""
    return t


# 5 ---------------------------------------------------------------------------
def save(t: Tutorial) -> Path:
    p = work_dir(t.id) / "tutorial.json"
    p.write_text(t.model_dump_json(indent=2), encoding="utf-8")
    return p


def load_cached(video_id: str):
    p = config.TUTORIAL_DIR / video_id / "tutorial.json"
    if p.exists():
        return mark_tricky(Tutorial.model_validate_json(p.read_text(encoding="utf-8")))
    # A portable, previously analyzed example restored from the committed report.
    # Keep machine-local fresh analysis ahead of this bundled fallback.
    bundled = config.SAMPLE_DIR / "analyzed" / video_id / "tutorial.json"
    if bundled.exists():
        return mark_tricky(Tutorial.model_validate_json(bundled.read_text(encoding="utf-8")))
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
        return mark_tricky(load_sample(url))
    try:
        steps, _, meta = build_steps(url, vid)
    except Exception as e:
        set_progress(vid, "error", str(e)[:200])
        raise
    t = Tutorial(
        id=vid, source=Source(url=url, video_id=vid, **meta), created_by="pipeline",
        steps=[Step(index=i + 1, title=s["title"], goal=s["goal"], start=s["start"], end=s["end"],
                    ref_frames=s["ref_frames"], actions=s.get("actions") or [],
                    orientation_matters=bool(s.get("orientation_matters"))) for i, s in enumerate(steps)],
    )
    mark_tricky(t)
    save(t)
    set_progress(vid, "done", f"{len(steps)} steps")
    return t
