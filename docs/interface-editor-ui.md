> 2026-12-10 interaction-controls update: the historical layout notes below are superseded for buttons by [interaction-spec.md](interaction-spec.md). The header mode selector and duplicate settings entry are removed. Auto guide is in Settings; Pause/Resume controls playback and checks together. Contextual Stay, Undo and Resume auto guide controls support recovery.

# Interface editor UI

Branch: `followsync-interface-editor`  
Base: `790b595` (`main` at the time this branch was created)

The approved visual reference is [followsync-white-editor-v3.png](design/followsync-white-editor-v3.png).

## What's connected

- White editor layout, subtle gray borders, Pretendard with system-font fallback, sentence-case labels.
- Fixed, globally centered **Loop step / Pause** selector: loop is the default; Pause holds at the unfinished step's end while automatic checks continue. The player pause button pauses playback; Stop session stops checking too.
- Horizontal, scrollable step timeline, segment time labels, playhead, expandable current-step detail, and video overlay controls.
- Existing YouTube input, analysis progress, camera selector, automatic checks, check log, and previous/replay/next actions.
- Speed, mute, fullscreen, camera disconnect, preview mirroring, and small-screen layouts.
- Thumbnails and current-step images use the **last `ref_frames` image** supplied by Analyze. Missing reference frames get neutral placeholders, never fabricated result images.
- Real completion requires two consecutive successful **non-mock** checks. While checkpoint integration is pending, the UI also shows clearly labeled temporary playback checks; those are separate from real completion. Mock results are explicitly labeled in the log.

The original `frog.json` mock sample is unchanged. A portable eight-step example is now restored from the committed analysis report and opens automatically, with its real reference images. Run with the team's existing real analysis configuration to populate the real instructions and thumbnails. The camera panel displays a real camera feed only after permission is granted. The reference image's staged origami photography is not baked into the app.

## Files

- `frontend/index.html`, `frontend/css/style.css`: editor structure, PNG icons extracted from the approved image, responsive visual styles.
- `frontend/js/ui.js`: rendering; retains the existing `renderSteps`, `setStatus`, `addLog`, `setMode` exports.
- `frontend/js/main.js`: connects the editor controls to existing modules; retains analysis-progress polling.
- `frontend/js/player.js`: adds read-only playback state, duration, mute/rate helpers, timeout/error handling; custom transport replaces native controls.
- `frontend/js/sync.js`: adds `opts.endBehavior` (`loop` by default, or `pause`), resumes after step navigation, and invalidates delayed results after stop/replay/navigation.
- `package.json`, `package-lock.json`, `tests/`: optional development-only checks. No frontend build step or runtime npm dependency is introduced.

The API schema, AI analysis process, camera-capture module, original sample and secrets are unchanged. `load_cached` now checks a bundled saved example after checking the machine-local cache. This branch does not implement QR/remote phone pairing; any camera exposed by the browser, including supported Continuity Camera devices, uses the original camera module.

## Run

Use the existing Python environment and `.env` configuration as described in the root README. From this branch:

```sh
uvicorn backend.main:app --reload --port 8017
```

Open `http://localhost:8017`. Using a different port allows the existing checkout/server to stay running.

## Checks

```sh
npm ci
npm test
# Start the backend on port 8017 first.
npx playwright install chromium
npm run test:ui
```

On macOS with Chrome installed, `CHROME_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm run test:ui` also works. `TEST_URL` can point at a different local backend.

- Four sync regression tests cover loop/hold behavior, two-check confirmation, stale-result rejection, and manual navigation.
- Browser integration uses deterministic YouTube/API stubs; it covers analysis, navigation, mode changes, speed/mute, settings, camera denial, failed-analysis recovery, and overflow/header collisions at 1584, 1280, 1024, 768 and 390 px. These checks do not measure live AI accuracy.
- Separately verified the real backend health endpoint, sample analysis response (nine steps), and real YouTube IFrame initialization. No paid AI request or real-camera recognition accuracy test was performed.

## Follow-up: raster icons and saved example

- All UI icons, including the main logo and dynamically rendered controls, use transparent PNGs cropped from the approved screenshot. `scripts/extract-ui-icons.py` and `frontend/assets/icons/source.json` record the extraction coordinates. No SVG symbols are used.
- The old clone did not include `data/tutorials` cache files because they are intentionally Git-ignored. Only the report/contact sheets were tracked.
- `data/samples/analyzed/b29eyGD81LQ` restores run 1's eight steps from the original report, and crops its eight original done frames from the contact sheet. It is marked `created_by: manual` to distinguish the import from new pipeline output.
- `/api/tutorials/<id>` and `/api/analyze` reuse the bundle when no newer local cache exists. The normal real-AI pipeline remains available for other videos and forced refreshes.
- Page load restores the last saved video, or the bundled jumping-frog example, via a GET request only. It does not trigger a new model analysis. Steps/thumbnails appear before waiting for YouTube.
- Video segments are still timestamp-controlled sections of the YouTube video, not separate downloadable clip files.
- `npm run test:example` verifies real-backend saved data, all eight images, PNG asset loading, segment selection and absence of new Analyze requests (YouTube stubbed). Python fallback/cache-priority regression checks: `python -m unittest discover -s tests -p test_bundled_example.py`.

## Temporary playback-check handoff

`frontend/js/main.js` currently uses `CHECK_DISPLAY_SOURCE = "playback-preview"`.
A playback observer checks the selected segment only after playback reaches its end.
Seeking directly to the end is allowed for design preview. A `segment-end` event from
Sync captures the boundary before loop/hold resets the player. This does not verify
that the whole video interval was watched or that the physical task was completed.
Paused card selection, skipping over other segments, and mock camera checks do not
create a real completion. Played checks persist within the loaded tutorial and clear
when another tutorial is loaded. They do not advance the sync engine or change AI requests.

For Yoono's checkpoint implementation:

1. Agree on the definitive checkpoint-completion event and step index with the sync owner.
2. Change `CHECK_DISPLAY_SOURCE` to `"checkpoint"` in `frontend/js/main.js`. This disables
   preview checks and automatically changes the small label to `Checkpoint checks`.
3. Feed confirmed step indices into the existing `completed` set in the `check` handler
   (replace the current two-hit/non-mock gate only if the new agreed contract differs),
   then call `render()`. `ui.updateStepChecks(completed)` is also available to update just
   the boxes without rebuilding the timeline. Never use `played` to authorize advancing.
4. Confirm incomplete/occluded results stay unchecked, revisiting a completed step keeps
   its check, loading a new tutorial resets checks, and mock results remain distinguishable.

Current change touches only the frontend UI/wiring, browser regression check and this
handoff note. The sync engine adds a presentation-only `segment-end` event before looping/holding; completion and auto-advance rules are unchanged. The camera module, backend and API contract are unchanged.
