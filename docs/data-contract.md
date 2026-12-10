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
- `ref_frames` = [start, mid-fold, completed]. Check uses the last frame as the completion reference.
- `created_by`: `pipeline` (analyzed), `sample` (mock fallback), `manual` (hand-edited)
- `mask` (optional): `[x, y, w, h]` as fractions of the video frame. The player covers this area, e.g. an on-screen folding diagram that test participants could fold from instead of following the video.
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
  "phase": "wrong",
  "confidence": 0.88,
  "reason": "The current fold appears incorrect",
  "failure_reason": "오른쪽 모서리가 기준 사진처럼 중앙 접힌 선에 닿아 있지 않아요.",
  "explanation_pending": false,
  "latency_ms": 430,
  "mock": false
}
```

- GPT-6.1 Terra compares the webcam photo and the completed reference through the Responses API with `service_tier: "fast"` and `reasoning.effort: "none"`. `phase` is `completed` when both the paper's overall outline and its visible crease pattern match, `wrong` for a visible mistake in the fold, and `uncertain` when the fold may still be in progress or the evidence is unclear.
- `matched_step_index` is the requested step for each model decision. If the completion reference or model answer is unavailable, `phase` is `uncertain` and `matched_step_index` is `null`.
- `confidence` is the model's estimate for the selected phase, displayed for diagnostics. `reason` is an app status message.
- `failure_reason` is an optional visual explanation for a `wrong` or `uncertain` model decision.
- The browser sends `include_explanation=false` and displays the step, phase, confidence, and latency in the check log.
- `latency_ms` includes image preparation and the phase decision. It also includes the explanation when requested in the same call.

## Sync rules (frontend/js/sync.js)

- Loop the current step: when playback passes `end`, seek to `start`
- Monitor hands and movement across the full camera frame. After observed movement, confirm a pause once the hands have been out of frame or motion has stopped for 250 ms, then send the full frame. Resumed motion cancels the pending pause.
- After an `uncertain` model decision, retry on a fresh frame once 750 ms have passed and the work area is still paused. Resumed motion cancels the scheduled retry, and the next pause triggers a new check. A `wrong` decision keeps the current step and waits for the next pause.
- Accept the in-flight decision if movement resumes. Discard it if the camera or step changes. Advance after one confirmed completion for the current step (`need` defaults to 1).
- Manual: Back, Replay, Next, click a step
