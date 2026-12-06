"""Run Analyze on several videos, several times each, and write a report.

    python scripts/try_analyze.py [runs_per_video] [url ...]

Writes data/tutorials/analyze_report.md. Needs OPENAI_API_KEY and ffmpeg.
"""
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from backend import config  # noqa: E402
from backend.analyze import pipeline as P  # noqa: E402

DEFAULT_URLS = [
    "https://www.youtube.com/watch?v=b29eyGD81LQ",  # W14 PoC frog
    "https://www.youtube.com/watch?v=Vlb2udqPx-M",  # Jo Nakashima, traditional jumping frog
    "https://www.youtube.com/watch?v=dV0JzvrYRNM",  # Origami World, classic jumping frog
]


def fmt(t):
    return f"{int(t // 60)}:{int(t % 60):02d}"


def main():
    runs = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    urls = sys.argv[2:] or DEFAULT_URLS
    if config.MOCK:
        print("No API key (mock mode). Put OPENAI_API_KEY in .env first.")
        return
    lines = ["# Analyze report", "", f"model: {config.ANALYZE_MODEL}, runs per video: {runs}", ""]
    for url in urls:
        vid = P.video_id_from_url(url)
        print(f"\n== {url}")
        d = P.work_dir(vid)
        t0 = time.time()
        try:
            video, meta = P.fetch_video(url, d)
            frames = P.extract_frames(video, d)
        except Exception as e:
            print(f"  download failed: {e}")
            lines += [f"## {url}", "", f"download failed: {e}", ""]
            continue
        caps, hints = P.read_captions(d), P.read_hints(d)
        prep = time.time() - t0
        lines += [f"## {meta.get('title')}", url, "",
                  f"duration {fmt(meta.get('duration') or 0)}, frames {len(frames)}, captions {len(caps)} lines, "
                  f"chapters {len(hints.get('chapters') or [])}, download+frames {prep:.0f}s", ""]
        counts = []
        for r in range(runs):
            t1 = time.time()
            try:
                steps = P.segment_steps(frames, meta, caps, hints)
            except Exception as e:
                lines += [f"### run {r + 1}: FAILED - {e}", ""]
                print(f"  run {r + 1}: failed {e}")
                continue
            counts.append(len(steps))
            print(f"  run {r + 1}: {len(steps)} steps in {time.time() - t1:.0f}s")
            lines += [f"### run {r + 1}: {len(steps)} steps, {time.time() - t1:.0f}s", ""]
            for i, s in enumerate(steps, 1):
                lines.append(f"{i}. **{s['title']}** ({fmt(s['start'])}-{fmt(s['end'])}, done {fmt(s['done_at'])})  ")
                lines.append(f"   {s['goal']}")
            lines.append("")
        if counts:
            lines += [f"step count per run: {counts}"
                      + (f", spread {max(counts) - min(counts)}" if len(counts) > 1 else ""), ""]
    out = config.TUTORIAL_DIR / "analyze_report.md"
    out.write_text("\n".join(lines), encoding="utf-8")
    print(f"\nReport: {out}")


if __name__ == "__main__":
    main()
