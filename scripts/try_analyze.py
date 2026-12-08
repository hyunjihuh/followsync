"""Run Analyze on several videos, several times each, and write a report.

    python scripts/try_analyze.py [runs_per_video] [url ...]

Writes data/tutorials/analyze_report.md and, for each video, a contact sheet of the
"done" reference frames (data/tutorials/<id>/done_frames_run1.jpg) so you can check
by eye that each frame really shows the finished step. Needs OPENAI_API_KEY.
"""
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from backend import config  # noqa: E402
from backend.analyze import pipeline as P  # noqa: E402
from gt_score import action_score, fmt_line, load_gt, score  # noqa: E402

ENGINE = os.getenv("ANALYZE_ENGINE", config.ANALYZE_ENGINE)

DEFAULT_URLS = [
    "https://www.youtube.com/watch?v=b29eyGD81LQ",  # W14 PoC frog, no captions
    "https://www.youtube.com/watch?v=Vlb2udqPx-M",  # Jo Nakashima frog, chapters
    "https://www.youtube.com/watch?v=dV0JzvrYRNM",  # Origami World frog, captions
    "https://www.youtube.com/watch?v=FSijU52XJ7w",  # traditional crane, ~9 min, narrated
]


def fmt(t):
    return f"{int(t // 60)}:{int(t % 60):02d}"


def contact_sheet(steps, out_path: Path):
    """Grid of each step's done frame with its number and title."""
    from PIL import Image, ImageDraw

    thumbs = []
    for i, s in enumerate(steps, 1):
        p = config.ROOT / s["ref_frames"][-1].lstrip("/")
        im = Image.open(p).convert("RGB")
        im.thumbnail((320, 240))
        canvas = Image.new("RGB", (320, 270), "white")
        canvas.paste(im, ((320 - im.width) // 2, 30))
        d = ImageDraw.Draw(canvas)
        flag = "" if s.get("done_clear", True) else "  (unclear)"
        d.text((6, 8), f"{i}. {s['title'][:40]}{flag}  @{fmt(s['done_at'])}", fill="black")
        thumbs.append(canvas)
    cols = 4
    rows = (len(thumbs) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * 320, rows * 270), "white")
    for k, t in enumerate(thumbs):
        sheet.paste(t, ((k % cols) * 320, (k // cols) * 270))
    sheet.save(out_path, quality=85)


def main():
    runs = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    urls = sys.argv[2:] or DEFAULT_URLS
    if config.MOCK:
        print("No API key (mock mode). Put OPENAI_API_KEY in .env first.")
        return
    lines = ["# Analyze report", "", f"engine: {ENGINE}, model: {config.ANALYZE_MODEL}, runs per video: {runs}",
             "hints: captions, on-screen text, speech; pass 1 + long-step split + gap check, then 1 s refine", ""]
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
        hints = P.read_hints(d)
        duration = meta.get("duration") or frames[-1][0]
        gt = load_gt(vid)
        lines += [f"## {meta.get('title')}", url, "",
                  f"duration {fmt(duration)}, frames {len(frames)}, chapters {len(hints.get('chapters') or [])}, "
                  f"download+frames {time.time() - t0:.0f}s", ""]
        counts = []
        for r in range(runs):
            t1 = time.time()
            try:
                rough, info = P.segment_all(vid, d, frames, meta, duration, lambda x: print("   ", x),
                                            engine=ENGINE, url=url)
                t2 = time.time()
                steps = P.refine_steps(rough, frames, duration)
                for s in steps:
                    s["ref_frames"] = P.pick_ref_frames(s, frames, vid)
            except Exception as e:
                lines += [f"### run {r + 1}: FAILED - {e}", ""]
                print(f"  run {r + 1}: failed {e}")
                continue
            counts.append(len(steps))
            unclear = sum(1 for s in steps if not s.get("done_clear", True))
            (d / f"analysis_{ENGINE}_run{r + 1}.json").write_text(json.dumps(steps, ensure_ascii=False, indent=1), encoding="utf-8")
            res = score(steps, gt) if gt else None
            act = action_score(steps, gt) if gt else None
            print(f"  run {r + 1}: {len(steps)} steps, hints {info}, pass1 {t2 - t1:.0f}s + pass2 {time.time() - t2:.0f}s")
            if act:
                print(f"    ACTIONS: {act['actions']} actions in {act['checkpoints']} checkpoints, "
                      f"answer-key coverage {act['action_recall']}, missing {act['action_missing']}")
            if res:
                print("   ", fmt_line(res))
                print(f"    lumped {res['lumped_detail']} missing {res['missing_detail']} extra {res['extra_detail']}")
            lines += [f"### run {r + 1}: {len(steps)} steps, pass1 {t2 - t1:.0f}s + pass2 {time.time() - t2:.0f}s, "
                      f"unclear done frames {unclear}", "", f"hints: {info}", ""]
            if act:
                lines += [f"**actions vs answer key**: {act['actions']} actions in {act['checkpoints']} checkpoints, "
                          f"coverage {act['action_recall']}, missing {act['action_missing']}", ""]
            if res:
                lines += [f"**checkpoints vs answer key**: {fmt_line(res)}  ",
                          f"lumped (step: answer-key steps) {res['lumped_detail']}, missing {res['missing_detail']}, "
                          f"extra {res['extra_detail']}", ""]
            for i, s in enumerate(steps, 1):
                flag = "" if s.get("done_clear", True) else " ⚠ unclear"
                lines.append(f"{i}. **{s['title']}** ({fmt(s['start'])}-{fmt(s['end'])}, done {fmt(s['done_at'])}){flag}  ")
                lines.append(f"   {s['goal']}" + ("  (orientation matters)" if s.get("orientation_matters") else ""))
                for a in s.get("actions") or []:
                    lines.append(f"   - {fmt(a['t'])} {a['text']}")
            lines.append("")
            if r == 0:
                sheet = d / "done_frames_run1.jpg"
                try:
                    contact_sheet(steps, sheet)
                    lines += [f"done frames: {sheet.relative_to(config.ROOT)}", ""]
                except Exception as e:
                    print(f"  contact sheet failed: {e}")
        if counts:
            lines += [f"step count per run: {counts}"
                      + (f", spread {max(counts) - min(counts)}" if len(counts) > 1 else ""), ""]
    out = config.TUTORIAL_DIR / f"analyze_report_{ENGINE}.md"
    out.write_text("\n".join(lines), encoding="utf-8")
    print(f"\nReport: {out}")


if __name__ == "__main__":
    main()
