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
- `ref_frames` = [start, mid-fold, completed]. Check uses the last one
- `created_by`: `pipeline` (analyzed), `sample` (mock fallback), `manual` (hand-edited)

## Check — `POST /api/check`

Request

```json
{ "tutorial_id": "b29eyGD81LQ", "step_index": 1, "image": "data:image/jpeg;base64,..." }
```

Response

```json
{ "completed": false, "confidence": 0.42, "reason": "crease not visible yet", "latency_ms": 1820, "mock": false }
```

## Sync rules (frontend/js/sync.js)

- Loop the current step: when playback passes `end`, seek to `start`
- Check every `gap` seconds (default 2.5), skip if the previous check is still running
- Advance after `need` consecutive `completed: true` (default 2)
- Manual: Back, Replay, Next, click a step
