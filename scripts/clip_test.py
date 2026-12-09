"""Stand-in for live streaming (the Live API is not enabled for our key).

For each answer-key step, every ASK seconds ask Gemini "is this step done?" two ways:
  clip  - the last CLIP seconds of video (what a streaming model would have seen)
  image - one still frame at that moment (what our current photo check sends)
The tutorial video plays the role of the user's camera; the corner diagram is masked.
Usage: .venv/bin/python scripts/clip_test.py <video_id> [ask_sec] [clip_sec]
"""
import json, os, subprocess, sys, tempfile, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from dotenv import load_dotenv  # noqa: E402
load_dotenv(ROOT / ".env")
import imageio_ffmpeg  # noqa: E402
from google import genai  # noqa: E402
from google.genai import types  # noqa: E402

VID = sys.argv[1] if len(sys.argv) > 1 else "Vlb2udqPx-M"
ASK = float(sys.argv[2]) if len(sys.argv) > 2 else 2.0
CLIP = float(sys.argv[3]) if len(sys.argv) > 3 else 6.0
VIDEO = ROOT / "data" / "tutorials" / VID / "video.mp4"
GT = json.loads((ROOT / "scripts" / f"gt_{VID}.json").read_text(encoding="utf-8"))
OUT = ROOT / "data" / "live_test"
OUT.mkdir(parents=True, exist_ok=True)
FF = imageio_ffmpeg.get_ffmpeg_exe()
MASK = "drawbox=x=iw*0.74:y=0:w=iw*0.26:h=ih*0.58:color=0xF4F4F4:t=fill,scale=480:-2"
client = genai.Client(api_key=os.getenv("GEMINI_API_KEY"))
MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-2.5-flash"]

PROMPT = ("You see the camera of a person folding origami. Step goal: {title}. In this step the person: {acts}. "
          "Answer with exactly one word: DONE if the paper now clearly shows the result of this step "
          "(rotated or mirrored results also count), otherwise NOT_YET.")


def clip_bytes(t):
    start = max(0.0, t - CLIP)
    with tempfile.NamedTemporaryFile(suffix=".mp4") as f:
        subprocess.run([FF, "-loglevel", "error", "-y", "-ss", f"{start:.2f}", "-i", str(VIDEO), "-t", f"{t - start:.2f}",
                        "-an", "-vf", MASK, "-r", "2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", f.name], check=True)
        return Path(f.name).read_bytes()


def frame_bytes(t):
    r = subprocess.run([FF, "-loglevel", "error", "-ss", f"{t:.2f}", "-i", str(VIDEO), "-frames:v", "1", "-vf", MASK,
                        "-f", "image2", "-c:v", "mjpeg", "-"], capture_output=True, check=True)
    return r.stdout


def ask(model, prompt, data, mime):
    t0 = time.perf_counter()
    r = client.models.generate_content(model=model, contents=[types.Part.from_bytes(data=data, mime_type=mime), prompt])
    text = (r.text or "").strip().upper()
    u = r.usage_metadata
    return ("DONE" if text.startswith("DONE") else "NOT_YET", round(time.perf_counter() - t0, 2),
            getattr(u, "prompt_token_count", None), getattr(u, "candidates_token_count", None))


def pick_model():
    img = frame_bytes(40)
    for m in MODELS:
        try:
            ask(m, "Answer OK", img, "image/jpeg")
            return m
        except Exception as e:
            print("model fail", m, str(e)[:100], flush=True)
    raise SystemExit("no model")


model = pick_model()
print("model", model, flush=True)
steps = GT["steps"]
results = []
for i, s in enumerate(steps):
    end = min(steps[i + 1]["start"] if i + 1 < len(steps) else s["done"] + 10, s["done"] + 10)
    prompt = PROMPT.format(title=s["title"], acts="; ".join(a["text"] for a in s.get("actions", [])))
    rec = {"n": s["n"], "title": s["title"], "gt_done": s["done"], "manual": s.get("check") == "manual"}
    for mode in ("clip", "image"):
        log, first = [], None
        t = s["start"] + ASK
        while t <= end:
            try:
                data, mime = (clip_bytes(t), "video/mp4") if mode == "clip" else (frame_bytes(t), "image/jpeg")
                ans, lat, tin, tout = ask(model, prompt, data, mime)
            except Exception as e:
                ans, lat, tin, tout = "ERROR", None, None, None
                print("  err", str(e)[:120], flush=True)
            log.append({"t": t, "answer": ans, "latency": lat, "in_tokens": tin, "out_tokens": tout})
            print(f"  step {s['n']} {mode} t={t:.0f} {ans} {lat}s in={tin}", flush=True)
            if ans == "DONE":
                first = t
                break
            t += ASK
        lats = [x["latency"] for x in log if x["latency"]]
        rec[mode] = {"done_at": first, "delay": None if first is None else round(first - s["done"], 1),
                     "early": first is not None and first < s["done"] - 3, "asks": len(log),
                     "avg_latency": round(sum(lats) / len(lats), 2) if lats else None,
                     "in_tokens": sum(x["in_tokens"] or 0 for x in log), "log": log}
    results.append(rec)

(OUT / f"clip_vs_image_{VID}.json").write_text(json.dumps({"model": model, "ask": ASK, "clip": CLIP, "results": results}, ensure_ascii=False, indent=1))
lines = [f"# clip (live stand-in) vs image — {VID}", f"model {model}, ask every {ASK}s, clip {CLIP}s", ""]
for r in results:
    c, m = r["clip"], r["image"]
    lines.append(f"- {r['n']} {r['title']}{' (manual)' if r['manual'] else ''}: GT {r['gt_done']} | clip {c['done_at']} "
                 f"(delay {c['delay']}, early {c['early']}, {c['avg_latency']}s, {c['in_tokens']} tok) | image {m['done_at']} "
                 f"(delay {m['delay']}, early {m['early']}, {m['avg_latency']}s, {m['in_tokens']} tok)")
(OUT / f"clip_vs_image_{VID}.md").write_text("\n".join(lines), encoding="utf-8")
print("\n".join(lines))
