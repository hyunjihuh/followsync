"""Compare analysis steps with a hand-made answer key (docs/analyze-test/gt/<video_id>.json).

Each answer-key step has the moment its finished shape is reached ("done"). An analysis step
"owns" every answer-key done moment that falls inside its [start, end]. Then:
  exact    one analysis step owns exactly one answer-key step
  lumped   one analysis step owns two or more answer-key steps (they were merged)
  missing  no analysis step owns that answer-key step (it was skipped)
  extra    an analysis step owns nothing (over-split or not a real step)

With two-layer output (steps + actions) the main number is action recall: the share of answer-key steps
that have an action starting inside them (from 4 s before the answer-key start to 2 s after its done moment).
Each action counts for one answer-key step only.
"""
import json
from pathlib import Path

GT_DIR = Path(__file__).resolve().parent.parent / "docs" / "analyze-test" / "gt"
TOL = 2.0  # seconds of slack at the end of an analysis step


def load_gt(video_id: str):
    p = GT_DIR / f"{video_id}.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None


def score(steps, gt):
    g = gt["steps"]
    owner = {}
    for k, s in enumerate(steps):
        for j, x in enumerate(g):
            if j not in owner and s["start"] - TOL <= x["done"] <= s["end"] + TOL:
                owner[j] = k
    by_step = {}
    for j, k in owner.items():
        by_step.setdefault(k, []).append(j)
    exact = [(k, js[0]) for k, js in by_step.items() if len(js) == 1]
    lumped = [(k, js) for k, js in by_step.items() if len(js) > 1]
    missing = [j for j in range(len(g)) if j not in owner]
    extra = [k for k in range(len(steps)) if k not in by_step]
    err = [abs(steps[k].get("done_at", steps[k]["end"]) - g[j]["done"]) for k, j in exact]
    return {
        "gt_steps": len(g), "found_steps": len(steps),
        "exact": len(exact), "lumped": sum(len(js) for _, js in lumped), "missing": len(missing), "extra": len(extra),
        "score": round(len(exact) / len(g), 2),
        "done_err_avg": round(sum(err) / len(err), 1) if err else None,
        "lumped_detail": [[k + 1, [g[j]["n"] for j in js]] for k, js in lumped],
        "missing_detail": [g[j]["n"] for j in missing],
        "extra_detail": [k + 1 for k in extra],
    }


def action_score(steps, gt):
    acts = sorted((a["t"], a["text"]) for s in steps for a in (s.get("actions") or []))
    used, hit, miss = set(), [], []
    for x in gt["steps"]:
        k = next((i for i, (t, _) in enumerate(acts) if i not in used and x["start"] - 4 <= t <= x["done"] + 2), None)
        if k is None:
            miss.append(x["n"])
        else:
            used.add(k)
            hit.append(x["n"])
    return {"actions": len(acts), "action_recall": round(len(hit) / len(gt["steps"]), 2), "action_missing": miss,
            "checkpoints": len(steps)}


def fmt_line(r):
    return (f"answer key {r['gt_steps']} / found {r['found_steps']}: exact {r['exact']}, lumped {r['lumped']}, "
            f"missing {r['missing']}, extra {r['extra']} -> score {r['score']}"
            + (f", done frame off by {r['done_err_avg']}s avg" if r['done_err_avg'] is not None else ""))
