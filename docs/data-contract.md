# Data contract

Source of truth: `backend/schemas.py`. Update this file together with it.

## Tutorial — output of `POST /api/analyze`

Request

```json
{ "url": "https://www.youtube.com/watch?v=b29eyGD81LQ", "force": false }
```

Response

```json
{
  "id": "b29eyGD81LQ",
  "source": {
    "type": "youtube",
    "url": "https://www.youtube.com/watch?v=b29eyGD81LQ",
    "video_id": "b29eyGD81LQ",
    "title": "Origami jumping frog",
    "duration": 240
  },
  "steps": [
    {
      "index": 1,
      "title": "Fold in half",
      "goal": "A long rectangle with one vertical crease down the middle",
      "start": 5.0,
      "end": 30.0,
      "ref_frames": [
        "/data/tutorials/b29eyGD81LQ/frames/f_00006.jpg",
        "/data/tutorials/b29eyGD81LQ/frames/f_00018.jpg",
        "/data/tutorials/b29eyGD81LQ/frames/f_00030.jpg"
      ]
    }
  ],
  "created_by": "pipeline",
  "version": 1
}
```

- `index` starts at 1
- `start`, `end` are seconds in the YouTube video
- `goal` describes the finished state of the step. Check compares the webcam against it, so write what is **visible**, not the action
- `completion_criteria` optionally lists observable conditions for completion. Check also accepts tutorials with only `goal` and reference photos.
- `ref_frames` = [start, mid-fold, completed]. Check sends the last frame and, if available and distinct, the preceding frame for comparison.
- `created_by`: `pipeline` (analyzed), `sample` (mock fallback), `manual` (hand-edited)
- Steps where the paper doesn't visibly change (flipping it over) are merged into the next step, so every step can be checked by camera
- Segments are back to back: a step's `end` is usually the next step's `start`

While `POST /api/analyze` runs (about 30 s to 1 min for a new video), `GET /api/analyze/status/<video_id>` returns
`{ "stage": "download" | "frames" | "segment" | "refine" | "done" | "error" | "idle", "detail": "Refining 12 steps (2/3)" }`.

## Check — `POST /api/check`

Request

```json
{ "tutorial_id": "b29eyGD81LQ", "step_index": 1, "image": "data:image/jpeg;base64,..." }
```

Response

```json
{
  "completed": false,
  "matched_step_index": 1,
  "phase": "folding",
  "confidence": 0.88,
  "reason": "The current fold appears unfinished",
  "latency_ms": 430,
  "mock": false
}
```

- `phase` is `folding`, `completed`, or `uncertain`. Missing completion references, hidden features, or a different step can result in `uncertain`.
- `matched_step_index` is the requested step for `folding` and `completed`, and `null` for `uncertain`.
- `confidence` is diagnostic. `reason` is an app status message. `latency_ms` includes preparing the reference images and calling the Decisions API.

## Sync rules (frontend/js/sync.js)

- Loop the current step: when playback passes `end`, seek to `start`
- Check every `gap` seconds (default 2.5), skip if the previous check is still running
- Advance after `need` consecutive completions for the current step (default 2). An unfinished fold, uncertain result, failed check, or camera or playback change resets the count.
- Manual: Back, Replay, Next, click a step
