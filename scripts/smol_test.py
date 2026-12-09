"""Real streaming test with a small local model (SmolVLM on Apple Silicon via mlx-vlm).
The tutorial video plays the user's camera: one frame per second, in real time, diagram masked.
For each answer-key step, ask DONE / NOT_YET on every frame until DONE.
Usage: .venv/bin/python scripts/smol_test.py <video_id>
"""
import json, sys, time, tempfile
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
VID = sys.argv[1] if len(sys.argv) > 1 else "Vlb2udqPx-M"
FRAMES = ROOT / "data" / "tutorials" / VID / "frames"
GT = json.loads((ROOT / "scripts" / f"gt_{VID}.json").read_text(encoding="utf-8"))
OUT = ROOT / "data" / "live_test"
OUT.mkdir(parents=True, exist_ok=True)
MASK = [0.74, 0.0, 0.26, 0.58]
MODELS = ["mlx-community/SmolVLM2-2.2B-Instruct-mlx", "mlx-community/SmolVLM-Instruct-4bit",
          "mlx-community/SmolVLM-500M-Instruct-bf16", "HuggingFaceTB/SmolVLM-500M-Instruct"]

from mlx_vlm import load, generate  # noqa: E402
from mlx_vlm.prompt_utils import apply_chat_template  # noqa: E402
from mlx_vlm.utils import load_config  # noqa: E402

model = processor = config = name = None
for m in MODELS:
    try:
        model, processor = load(m)
        config = load_config(m)
        name = m
        break
    except Exception as e:
        print("load fail", m, str(e)[:120], flush=True)
if model is None:
    raise SystemExit("no SmolVLM model loaded")
print("model", name, flush=True)

tmp = Path(tempfile.mkdtemp())


def frame_path(t):
    p = FRAMES / f"f_{int(t) + 1:05d}.jpg"
    if not p.exists():
        return None
    im = Image.open(p).convert("RGB")
    W, H = im.size
    ImageDraw.Draw(im).rectangle([MASK[0] * W, 0, W, MASK[3] * H], fill=(244, 244, 244))
    q = tmp / f"{int(t)}.jpg"
    im.save(q, quality=85)
    return str(q)


def ask(img, title, acts):
    prompt = (f"This is a camera photo of someone folding origami. Step goal: {title}. In this step: {acts}. "
              "Does the paper now clearly show the result of this step? Answer only YES or NO.")
    formatted = apply_chat_template(processor, config, prompt, num_images=1)
    t0 = time.perf_counter()
    out = generate(model, processor, formatted, [img], max_tokens=3, verbose=False)
    text = getattr(out, "text", out)
    return ("DONE" if "YES" in str(text).upper() else "NOT_YET"), round(time.perf_counter() - t0, 2), str(text)[:20]


steps = GT["steps"]
results = []
for i, s in enumerate(steps):
    end = min(steps[i + 1]["start"] if i + 1 < len(steps) else s["done"] + 10, s["done"] + 10)
    acts = "; ".join(a["text"] for a in s.get("actions", []))
    log, first = [], None
    t = s["start"] + 1
    while t <= end:
        img = frame_path(t)
        if img:
            ans, lat, raw = ask(img, s["title"], acts)
            log.append({"t": t, "answer": ans, "latency": lat, "raw": raw})
            print(f"  step {s['n']} t={t:.0f} {ans} {lat}s", flush=True)
            if ans == "DONE":
                first = t
                break
        t += 1
    lats = [x["latency"] for x in log]
    results.append({"n": s["n"], "title": s["title"], "gt_done": s["done"], "done_at": first,
                    "delay": None if first is None else round(first - s["done"], 1),
                    "early": first is not None and first < s["done"] - 3, "asks": len(log),
                    "avg_latency": round(sum(lats) / len(lats), 2) if lats else None, "log": log})
(OUT / f"smol_{VID}.json").write_text(json.dumps({"model": name, "results": results}, ensure_ascii=False, indent=1))
lines = [f"# SmolVLM streaming test {VID}", f"model {name}", ""]
for r in results:
    lines.append(f"- {r['n']} {r['title']}: GT {r['gt_done']} | smol {r['done_at']} (delay {r['delay']}, early {r['early']}, "
                 f"{r['asks']} frames, {r['avg_latency']}s/frame)")
(OUT / f"smol_{VID}.md").write_text("\n".join(lines), encoding="utf-8")
print("\n".join(lines))
