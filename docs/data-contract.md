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
- `goal` describes the finished state of the step for tutorial display.
- `completion_criteria` optionally lists observable conditions for completion. Check compares the step title, reference photos and any listed criteria with the camera frame.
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
  "failure_reason": "오른쪽 모서리가 기준 사진처럼 중앙 접힌 선에 닿아 있지 않아요.",
  "explanation_pending": false,
  "latency_ms": 430,
  "mock": false
}
```

- The model compares the webcam photo and the completed reference. `phase` is `completed` when they match and `folding` otherwise. The app returns `uncertain` if there is no completion reference or no valid model answer.
- `matched_step_index` is the requested step for `folding` and `completed`, and `null` for `uncertain`.
- `confidence` is diagnostic. `reason` is an app status message.
- `failure_reason` is a short visual explanation requested from the Responses API after a `folding` decision.
- The browser sends `include_explanation=false` as a query parameter to display the decision immediately. If `explanation_pending` is true, it submits the same request body plus `phase` to `POST /api/check/explanation`. The response contains `failure_reason`, which updates the original log entry.
- `latency_ms` includes image preparation and the phase decision. It also includes the explanation when requested in the same call.

## Sync rules (frontend/js/sync.js)

- Loop the current step: when playback passes `end`, seek to `start`
- Monitor hands and changes in the work area in the browser. Send one photo per pause on the first frame without motion or hand coverage after observed movement.
- Discard a decision if work resumes or the camera or step changes while the request is in flight. Advance after one confirmed completion for the current step (`need` defaults to 1).
- Manual: Back, Replay, Next, click a step
