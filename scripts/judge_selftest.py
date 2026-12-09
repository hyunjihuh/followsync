"""Run the real judge on frames from the tutorial video itself, step by step.

    python scripts/judge_selftest.py VIDEO_ID [VIDEO_ID ...]

For every step of the bundled tutorial (data/samples/analyzed/<id>/tutorial.json) it sends two
video frames as if they came from the camera, with the on-screen diagram painted over like the app does:
  - start: the paper right as the step begins (the previous step's shape) -> should NOT be completed
  - end:   the paper at the end of the step                                -> should be completed
This is not a phone camera (no lighting, angle or hand differences), so it is the easy case: a step that
fails here will fail with a phone too. Needs OPENAI_API_KEY and data/tutorials/<id>/video.mp4.
"""
import base64
import io
import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from backend import config  # noqa: E402
from backend.analyze.pipeline import ffmpeg_exe  # noqa: E402
from backend.check.judge import judge  # noqa: E402
from backend.schemas import Tutorial  # noqa: E402


def frame(video: Path, t: float, mask) -> str:
    from PIL import Image, ImageDraw
    raw = subprocess.run([ffmpeg_exe(), "-loglevel", "error", "-ss", f"{max(0, t):.2f}", "-i", str(video),
                          "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "-"], capture_output=True, check=True).stdout
    im = Image.open(io.BytesIO(raw)).convert("RGB")
    if mask:
        W, H = im.size
        x, y, w, h = mask
        ImageDraw.Draw(im).rectangle([W * x, H * y, W * (x + w), H * (y + h)], fill=(244, 244, 244))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=85)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def main():
    out = []
    for vid in sys.argv[1:]:
        t = Tutorial(**json.loads((config.SAMPLE_DIR / "analyzed" / vid / "tutorial.json").read_text()))
        video = config.TUTORIAL_DIR / vid / "video.mp4"
        out.append(f"## {vid} ({t.source.title})")
        ok = 0
        for s in t.steps:
            row = []
            for label, when, want in (("start", s.start + 1.0, False), ("end", s.end - 1.0, True)):
                t0 = time.time()
                r = judge(t, s, frame(video, when, t.mask), include_explanation=False)
                good = r.completed == want
                ok += good
                row.append(f"{label} {when:.0f}s -> {r.phase} ({r.confidence:.2f}, {time.time() - t0:.1f}s){'' if good else ' X'}")
            line = f"{s.index}. {s.title}: " + " | ".join(row)
            print(line, flush=True)
            out.append(line)
        out.append(f"correct {ok}/{2 * len(t.steps)}")
        print(out[-1], flush=True)
    rep = config.TUTORIAL_DIR / "judge_selftest.md"
    rep.write_text("\n".join(out) + "\n", encoding="utf-8")
    print(f"Report: {rep}")


if __name__ == "__main__":
    main()
