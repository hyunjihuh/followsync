"""Live streaming test: stream a tutorial video as if it were the user's camera into the
Gemini Live API, ask "done?" every few seconds, and compare with the answer key's done times.

Usage: .venv/bin/python scripts/live_test.py <video_id> [ask_every_sec]
Writes data/live_test/<video_id>.json and .md
"""
import asyncio, io, json, os, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from dotenv import load_dotenv  # noqa: E402
load_dotenv(ROOT / ".env")
from google import genai  # noqa: E402
from google.genai import types  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

VID = sys.argv[1] if len(sys.argv) > 1 else "Vlb2udqPx-M"
ASK_EVERY = float(sys.argv[2]) if len(sys.argv) > 2 else 2.0
MASK = [0.74, 0.0, 0.26, 0.58]  # Jo Nakashima corner diagram; a real camera has none
FRAMES = ROOT / "data" / "tutorials" / VID / "frames"
GT = json.loads((ROOT / "scripts" / f"gt_{VID}.json").read_text(encoding="utf-8"))
OUT = ROOT / "data" / "live_test"
OUT.mkdir(parents=True, exist_ok=True)

client = genai.Client(api_key=os.getenv("GEMINI_API_KEY"))


CANDIDATES = [
    "gemini-omni-flash-preview", "gemini-3.8-flash-live", "gemini-3.6-flash-live", "gemini-3.5-flash-live",
    "gemini-3.5-flash-live-preview", "gemini-live-3.5-flash", "gemini-3-flash-live", "gemini-3.8-flash",
    "gemini-live-2.5-flash-preview", "gemini-2.5-flash-live-preview", "gemini-live-2.5-flash",
    "gemini-2.0-flash-live-001", "gemini-2.0-flash-live-preview-04-09", "gemini-2.0-flash-exp",
    "gemini-2.5-flash-native-audio-preview-09-2025", "gemini-2.5-flash-preview-native-audio-dialog",
]


def list_models():
    out = []
    for m in client.models.list():
        acts = list(getattr(m, "supported_actions", None) or [])
        out.append((m.name.replace("models/", ""), acts))
    return out


async def pick_model():
    models = list_models()
    (OUT / "models.txt").write_text("\n".join(f"{n} {a}" for n, a in models), encoding="utf-8")
    names = [n for n, a in models]
    bidi = [n for n, a in models if any("bidi" in x.lower() for x in a)]
    live = [n for n in names if "live" in n.lower()]
    order = [n for n in bidi + live + CANDIDATES if n]
    seen = []
    for n in order:
        if n in seen:
            continue
        seen.append(n)
        try:
            cfg = types.LiveConnectConfig(response_modalities=["TEXT"])
            async with client.aio.live.connect(model=n, config=cfg) as s:
                await s.send_client_content(turns=types.Content(role="user", parts=[types.Part(text="Say OK")]), turn_complete=True)
                got = ""
                async for msg in s.receive():
                    if msg.text:
                        got += msg.text
                    if msg.server_content and msg.server_content.turn_complete:
                        break
            print("live ok:", n, repr(got[:20]), flush=True)
            return n, names
        except Exception as e:
            print("live fail:", n, type(e).__name__, str(e)[:120], flush=True)
    return None, names


def frame_bytes(t):
    p = FRAMES / f"f_{int(t) + 1:05d}.jpg"
    if not p.exists():
        return None
    im = Image.open(p).convert("RGB")
    W, H = im.size
    ImageDraw.Draw(im).rectangle([MASK[0] * W, MASK[1] * H, (MASK[0] + MASK[2]) * W, (MASK[1] + MASK[3]) * H], fill=(244, 244, 244))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=80)
    return buf.getvalue()


INSTR = (
    "You are watching a live camera of a person folding origami at a table. "
    "Current step goal: {title}. What the person does in this step: {acts}. "
    "When asked, answer with exactly one word: DONE if the paper now clearly shows the result of this step "
    "(rotated or mirrored results also count), otherwise NOT_YET."
)


async def run_step(model, step, end):
    acts = "; ".join(a["text"] for a in step.get("actions", []))
    cfg = types.LiveConnectConfig(
        response_modalities=["TEXT"],
        system_instruction=INSTR.format(title=step["title"], acts=acts),
    )
    log = []
    async with client.aio.live.connect(model=model, config=cfg) as session:
        t = step["start"]
        next_ask = t + ASK_EVERY
        while t <= end:
            data = frame_bytes(t)
            if data:
                await session.send_realtime_input(video=types.Blob(data=data, mime_type="image/jpeg"))
            if t >= next_ask:
                next_ask += ASK_EVERY
                sent = time.perf_counter()
                await session.send_client_content(
                    turns=types.Content(role="user", parts=[types.Part(text="Done?")]), turn_complete=True)
                text, usage = "", None
                async for msg in session.receive():
                    if msg.text:
                        text += msg.text
                    if getattr(msg, "usage_metadata", None):
                        usage = msg.usage_metadata
                    sc = msg.server_content
                    if sc and sc.turn_complete:
                        break
                lat = round(time.perf_counter() - sent, 2)
                ans = "DONE" if "DONE" in text.upper() and "NOT" not in text.upper() else "NOT_YET"
                tok = getattr(usage, "total_token_count", None) if usage else None
                log.append({"t": t, "answer": ans, "raw": text.strip()[:40], "latency": lat, "tokens": tok})
                print(f"  step {step['n']} t={t:.0f} {ans} {lat}s tokens={tok}", flush=True)
                if ans == "DONE":
                    break
            await asyncio.sleep(1.0)  # real time: one frame per second
            t += 1
    return log


async def main():
    model, names = await pick_model()
    if not model:
        raise SystemExit("No Live API model available for this key")
    print("using", model, flush=True)
    steps = GT["steps"]
    results = []
    for i, s in enumerate(steps):
        end = min((steps[i + 1]["start"] if i + 1 < len(steps) else s["done"] + 10), s["done"] + 10)
        try:
            log = await run_step(model, s, end)
            err = None
        except Exception as e:  # keep going so one failure does not end the test
            log, err = [], f"{type(e).__name__}: {e}"
            print("  error", err, flush=True)
        first = next((x["t"] for x in log if x["answer"] == "DONE"), None)
        results.append({"n": s["n"], "title": s["title"], "start": s["start"], "gt_done": s["done"],
                        "live_done": first, "delay": None if first is None else round(first - s["done"], 1),
                        "early": first is not None and first < s["done"] - 3, "log": log, "error": err})
    (OUT / f"{VID}.json").write_text(json.dumps({"model": model, "models": names, "ask_every": ASK_EVERY,
                                                  "results": results}, ensure_ascii=False, indent=1))
    lines = [f"# Live test {VID}", f"model: {model}, ask every {ASK_EVERY}s", ""]
    for r in results:
        lats = [x["latency"] for x in r["log"]]
        lines.append(f"- {r['n']} {r['title']}: GT {r['gt_done']}s, live {r['live_done']} "
                     f"(delay {r['delay']}, early {r['early']}), asks {len(lats)}, "
                     f"latency avg {round(sum(lats)/len(lats),2) if lats else None}s {r['error'] or ''}")
    (OUT / f"{VID}.md").write_text("\n".join(lines), encoding="utf-8")
    print("\n".join(lines))


asyncio.run(main())
