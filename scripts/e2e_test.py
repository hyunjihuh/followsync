"""End-to-end check without a phone: analyze a video with the real pipeline, then judge frames of the
same video against what the analysis produced.

    python scripts/e2e_test.py URL [URL ...]

For each URL: pipeline.analyze(force=True) makes a fresh tutorial (steps, actions, reference photos).
Then for every step two video frames are sent to the real judge as if they came from the camera:
  start: the paper right as the step begins (the previous step's shape) -> should NOT be completed
  done:  1 s after the analysis's own "finished" frame                     -> should be completed
  end:   1 s before the step's video segment ends (what the user last sees) -> should be completed
Writes data/e2e/<id>/result.json and small copies of the reference / start / end images.
The fresh tutorial is renamed to tutorial_e2e.json so it does not replace the bundled one in the app.
Needs OPENAI_API_KEY.
"""
import base64
import io
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from backend import config  # noqa: E402
from backend.analyze import pipeline as P  # noqa: E402
from backend.check.judge import judge  # noqa: E402
from backend.schemas import Tutorial  # noqa: E402

REUSE = "--reuse" in sys.argv


def grab(video: Path, t: float):
    from PIL import Image
    raw = subprocess.run([P.ffmpeg_exe(), "-loglevel", "error", "-ss", f"{max(0, t):.2f}", "-i", str(video),
                          "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "-"], capture_output=True, check=True).stdout
    return Image.open(io.BytesIO(raw)).convert("RGB")


def data_url(im) -> str:
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=85)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def thumb(im, path: Path):
    im = im.copy()
    im.thumbnail((400, 225))
    im.save(path, "JPEG", quality=75)


def main():
    from PIL import Image
    for url in [a for a in sys.argv[1:] if not a.startswith("--")]:
        vid = P.video_id_from_url(url)
        print(f"== {url}", flush=True)
        t0 = time.time()
        d = P.work_dir(vid)
        if REUSE and (d / "tutorial_e2e.json").exists():
            tut = Tutorial.model_validate_json((d / "tutorial_e2e.json").read_text(encoding="utf-8"))
        else:
            tut = P.analyze(url, force=True)
            if (d / "tutorial.json").exists():
                shutil.move(str(d / "tutorial.json"), str(d / "tutorial_e2e.json"))
        analyze_s = round(time.time() - t0)
        print(f"  analysis: {len(tut.steps)} steps in {analyze_s}s", flush=True)
        out = config.DATA_DIR / "e2e" / vid
        out.mkdir(parents=True, exist_ok=True)
        video = d / "video.mp4"
        res = {"id": vid, "title": tut.source.title, "analyze_s": analyze_s, "steps": []}
        for s in tut.steps:
            ref = Image.open(config.ROOT / s.ref_frames[-1].lstrip("/")).convert("RGB")
            thumb(ref, out / f"{s.index}-ref.jpg")
            done_t = int(Path(s.ref_frames[-1]).stem.split("_")[-1]) - 0.5   # frame f_00109 is at ~108.5 s (1 fps)
            row = {"n": s.index, "title": s.title, "goal": s.goal, "seg_start": s.start, "seg_end": s.end, "done_t": done_t,
                   "actions": [a.model_dump() if hasattr(a, "model_dump") else a for a in s.actions]}
            for label, when in (("start", s.start + 1.0), ("done", done_t + 1.0), ("end", s.end - 1.0)):
                im = grab(video, when)
                thumb(im, out / f"{s.index}-{label}.jpg")
                t1 = time.time()
                r = judge(tut, s, data_url(im), include_explanation=False)
                row[label] = {"t": when, "phase": r.phase, "confidence": r.confidence, "secs": round(time.time() - t1, 1)}
            res["steps"].append(row)
            print(f"  {s.index}. {s.title}: start -> {row['start']['phase']} | done -> {row['done']['phase']} | end -> {row['end']['phase']}", flush=True)
        (out / "result.json").write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
    print("DONE", flush=True)


if __name__ == "__main__":
    main()
