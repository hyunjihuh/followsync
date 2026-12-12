"""Re-judge the photos of a past session with the current judge (to compare verdict schemes).

    python scripts/rejudge.py <session_folder> <video_id> [step_map like 8=9]

session_folder holds checks.csv and photos/ from a study zip. Writes rejudge.csv and one contact
sheet per new phase into <session_folder>/rejudge/.
"""
import base64
import csv
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from PIL import Image, ImageDraw  # noqa: E402

from backend.analyze import pipeline as P  # noqa: E402
from backend.check.judge import judge  # noqa: E402


def main():
    folder, vid = Path(sys.argv[1]), sys.argv[2]
    step_map = dict(tuple(int(x) for x in a.split("=")) for a in sys.argv[3:])
    tutorial = P.load_cached(vid)
    rows = list(csv.DictReader(open(folder / "checks.csv", encoding="utf-8-sig")))
    out = folder / "rejudge"
    out.mkdir(exist_ok=True)

    def one(r):
        step_no = step_map.get(int(r["step"]), int(r["step"]))
        step = next(s for s in tutorial.steps if s.index == step_no)
        data = "data:image/jpeg;base64," + base64.b64encode((folder / r["photo"]).read_bytes()).decode()
        try:
            res = judge(tutorial, step, data)
            return r, step_no, res.phase, res.confidence
        except Exception as e:  # keep going
            return r, step_no, f"error: {e}", 0

    with ThreadPoolExecutor(max_workers=4) as ex:
        results = list(ex.map(one, rows))
    with open(out / "rejudge.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["check_number", "photo", "step", "judged_as_step", "old_phase", "old_conf", "new_phase", "new_conf"])
        for r, s, ph, c in results:
            w.writerow([r["check_number"], r["photo"], r["step"], s, r["ai_result"], r["confidence"], ph, c])
    by = {}
    for r, s, ph, c in results:
        by.setdefault(ph, []).append((r, ph, c))
    for ph, items in by.items():
        thumbs = []
        for r, _, c in items:
            im = Image.open(folder / r["photo"]).convert("RGB")
            im.thumbnail((200, 260))
            cv = Image.new("RGB", (200, 282), "white")
            cv.paste(im, (0, 22))
            ImageDraw.Draw(cv).text((3, 4), f"#{r['check_number']} s{r['step']} old {r['ai_result'][:4]} {c:.2f}", fill="red")
            thumbs.append(cv)
        cols = 8
        sheet = Image.new("RGB", (cols * 200, ((len(thumbs) + cols - 1) // cols) * 282), "white")
        for k, cv in enumerate(thumbs):
            sheet.paste(cv, ((k % cols) * 200, (k // cols) * 282))
        sheet.save(out / f"sheet_{ph.split(':')[0]}.jpg", quality=75)
    from collections import Counter
    print("old:", Counter(r["ai_result"] for r in rows))
    print("new:", Counter(ph for _, _, ph, _ in results))
    print("pairs:", Counter((r["ai_result"], ph) for r, _, ph, _ in results))


if __name__ == "__main__":
    main()
