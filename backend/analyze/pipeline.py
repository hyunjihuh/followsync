"""Analyze: YouTube link -> Tutorial (steps with time ranges + reference frames).

Owner: Hyunji (video analysis)

Pipeline
  1. fetch_video      yt-dlp downloads a low-res copy             [working]
  2. extract_frames   FFmpeg samples frames with timestamps       [working]
  3. segment_steps    GPT finds step boundaries + writes goals    [TODO]
  4. pick_ref_frames  start / mid-fold / completed per step       [TODO]
  5. save             data/tutorials/<video_id>/tutorial.json     [working]

Until segment_steps is done, analyze() falls back to the sample tutorial so the
rest of the team can keep working.
"""
import json
import re
import subprocess
from pathlib import Path
from typing import List, Tuple

from .. import config
from ..schemas import Source, Step, Tutorial

YOUTUBE_ID = re.compile(r"(?:v=|youtu\.be/|shorts/|embed/)([A-Za-z0-9_-]{11})")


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
    """Download a small copy (<=480p, no audio needed for frames)."""
    import yt_dlp

    opts = {
        "format": "bv*[height<=480][ext=mp4]/b[height<=480]/b",
        "outtmpl": str(out_dir / "video.%(ext)s"),
        "quiet": True,
        "noplaylist": True,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
        path = Path(ydl.prepare_filename(info))
    meta = {"title": info.get("title"), "duration": info.get("duration")}
    return path, meta


# 2 ---------------------------------------------------------------------------
def extract_frames(video: Path, out_dir: Path, fps: float = 1.0, width: int = 512) -> List[Tuple[float, Path]]:
    """Sample frames with FFmpeg. Returns [(timestamp_sec, path), ...].

    Slides say 3 fps; 1 fps is cheaper to start with. Tune later.
    """
    frames_dir = out_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(video),
         "-vf", f"fps={fps},scale={width}:-2", "-q:v", "4",
         str(frames_dir / "f_%05d.jpg")],
        check=True,
    )
    files = sorted(frames_dir.glob("f_*.jpg"))
    return [((i + 0.5) / fps, f) for i, f in enumerate(files)]


# 3 ---------------------------------------------------------------------------
def segment_steps(frames: List[Tuple[float, Path]], meta: dict) -> List[dict]:
    """TODO(Hyunji): find step boundaries and write a 'goal' for each step.

    Idea (from W14 slides):
      - send frames (e.g. every 2-3 s, low detail) + captions if available to ANALYZE_MODEL
      - ask for JSON: [{title, goal, start, end}] where goal = what the paper looks like when done
      - sanity checks: sorted, non-overlapping, each step >= 3 s
    Return a list of dicts with keys: title, goal, start, end.
    """
    raise NotImplementedError("segment_steps is not implemented yet")


# 4 ---------------------------------------------------------------------------
def pick_ref_frames(step: dict, frames: List[Tuple[float, Path]], video_id: str) -> List[str]:
    """TODO(Hyunji): choose start / mid-fold / completed frames for one step.

    Simple first version: frames closest to start, middle, and end - 0.5 s.
    Returns URLs served by the backend, e.g. /data/tutorials/<id>/frames/f_00012.jpg
    """
    if not frames:
        return []
    picks = [step["start"], (step["start"] + step["end"]) / 2, max(step["start"], step["end"] - 0.5)]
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
    try:
        video, meta = fetch_video(url, d)
        frames = extract_frames(video, d)
        raw_steps = segment_steps(frames, meta)
    except NotImplementedError:
        return load_sample(url)

    steps = [
        Step(index=i + 1, title=s["title"], goal=s["goal"], start=s["start"], end=s["end"],
             ref_frames=pick_ref_frames(s, frames, vid))
        for i, s in enumerate(raw_steps)
    ]
    t = Tutorial(id=vid, source=Source(url=url, video_id=vid, **meta), steps=steps, created_by="pipeline")
    save(t)
    return t
