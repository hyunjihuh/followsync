"""Re-analyze a video with the current pipeline and write a committed bundle
(data/samples/analyzed/<id>/: tutorial.json + step-NN-a/b/c.jpg with the diagram mask painted over).

    python scripts/build_bundle.py <video_id> [mask x y w h]

Writes to out/<id>/ next to the repo root so a person can review it before copying it into data/samples.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from PIL import Image, ImageDraw  # noqa: E402

from backend import config  # noqa: E402
from backend.analyze import pipeline as P  # noqa: E402
from backend.schemas import Source, Step, Tutorial  # noqa: E402


def paint_mask(img: Image.Image, mask):
    if not mask:
        return img
    x, y, w, h = mask
    W, H = img.size
    ImageDraw.Draw(img).rectangle([x * W, y * H, (x + w) * W, (y + h) * H], fill=(242, 242, 242))
    return img


def main():
    vid = sys.argv[1]
    mask = [float(v) for v in sys.argv[2:6]] if len(sys.argv) >= 6 else None
    url = f"https://www.youtube.com/watch?v={vid}"
    steps, frames, meta = P.build_steps(url, vid)
    out = config.ROOT / os.getenv("BUNDLE_OUT", "out") / vid
    out.mkdir(parents=True, exist_ok=True)
    tsteps = []
    for i, s in enumerate(steps, 1):
        refs = []
        for tag, src in zip("abc", s["ref_frames"]):
            img = Image.open(config.ROOT / src.lstrip("/")).convert("RGB")
            name = f"step-{i:02d}-{tag}.jpg"
            paint_mask(img, mask).save(out / name, quality=88)
            refs.append(f"/data/samples/analyzed/{vid}/{name}")
        tsteps.append(Step(index=i, title=s["title"], goal=s["goal"], start=s["start"], end=s["end"],
                           ref_frames=refs, actions=s.get("actions") or [],
                           orientation_matters=bool(s.get("orientation_matters"))))
    t = Tutorial(id=vid, source=Source(url=url, video_id=vid, **meta), created_by="pipeline", steps=tsteps)
    data = json.loads(t.model_dump_json())
    data.pop("tricky", None)
    for s in data["steps"]:
        s.pop("tricky", None)
        s.pop("tricky_reason", None)
    data["version"] = 2
    if mask:
        data["mask"] = mask
    (out / "tutorial.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

    thumbs = []
    for s in data["steps"]:
        im = Image.open(out / Path(s["ref_frames"][-1]).name).convert("RGB")
        im.thumbnail((320, 240))
        c = Image.new("RGB", (320, 262), "white")
        c.paste(im, (0, 22))
        ImageDraw.Draw(c).text((4, 5), f"{s['index']}. {s['title'][:36]} {s['start']}-{s['end']}", fill="black")
        thumbs.append(c)
    rows = (len(thumbs) + 2) // 3
    sheet = Image.new("RGB", (960, rows * 262), "white")
    for k, c in enumerate(thumbs):
        sheet.paste(c, ((k % 3) * 320, (k // 3) * 262))
    sheet.save(out / "sheet.jpg", quality=85)
    print(f"{vid}: {len(tsteps)} steps -> {out}")
    for s in data["steps"]:
        print(f"  {s['index']}. {s['title']} {s['start']}-{s['end']} ({len(s['actions'])} actions)")


if __name__ == "__main__":
    main()
