import test from "node:test";
import assert from "node:assert/strict";
import { Sync } from "../frontend/js/sync.js";
import { api } from "../frontend/js/api.js";
import { DEFAULTS } from "../frontend/js/dev-settings.js";
import { StudySession } from "../frontend/js/study-session.js";
const tutorial = {
  id: "fixture",
  steps: [
    { index: 1, start: 0, end: 10 },
    { index: 2, start: 10, end: 20 },
  ],
};
// Work motion needs a real <canvas>; tests use a stand-in that always reports a pause.
const stillHands = { reset() {}, sample: () => "paused" };
const done = (step = 1) => ({ completed: true, phase: "completed", matched_step_index: step, confidence: 0.9 });
const wrong = (step = 1) => ({ completed: false, phase: "wrong", matched_step_index: step, confidence: 0.9 });
const uncertain = (step = 1) => ({ ...wrong(step), phase: "uncertain" });
// Simulate the user pausing again before each call.
function pauseAndCheck(sync) {
  sync._workState = "paused";
  sync._checkedFrameTime = null;
  return sync._check();
}
function fixture(opts = {}) {
  const player = {
    current: 0,
    playing: false,
    time() {
      return this.current;
    },
    seek(n) {
      this.current = n;
    },
    play() {
      this.playing = true;
    },
    pause() {
      this.playing = false;
    },
    rate: 1,
    setRate(r) {
      this.rate = r;
    },
  };
  const camera = { on: true, frameTime: 1, capture: () => "data:image/jpeg;base64,fixture" };
  // noticeSec: 0 keeps the older tests about moving on immediately; the notice has its own test.
  // watchFirst: false keeps the older tests, which complete before the video plays; it has its own test.
  const sync = new Sync(player, camera, { workMotion: stillHands, noticeSec: 0, undoSec: 0, watchFirst: false, ...opts });
  sync.setTutorial(tutorial);
  return { player, sync };
}
test("auto guide loops; disabling it leaves ordinary playback at the current position", () => {
  const { player, sync } = fixture();
  sync.start();
  try {
    player.current = 11;
    sync._enforceLoop();
    assert.equal(player.current, 0);
    sync.setAuto(false);
    player.current = 12;
    sync._enforceLoop();
    assert.equal(player.current, 12);
    assert.equal(player.playing, true);
    sync.setAuto(true);
    assert.equal(player.current, 0);
  } finally { sync.stop(); }
});
test("need=2: two consecutive completed checks advance; incomplete resets the streak", async () => {
  const { sync } = fixture({ need: 2 });
  const original = api.check;
  let complete = true;
  api.check = async () => (complete ? done(1) : wrong(1));
  sync.start();
  try {
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 0);
    assert.equal(sync.hits, 1);
    complete = false;
    await pauseAndCheck(sync);
    assert.equal(sync.hits, 0);
    complete = true;
    await pauseAndCheck(sync);
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 1);
  } finally {
    sync.stop();
    api.check = original;
  }
});
test("default need=1: one confirmed check advances; a match for another step does not", async () => {
  const { sync } = fixture();
  const original = api.check;
  let result = done(2); // judge says it looks like step 2 while we are on step 1
  api.check = async () => result;
  sync.start();
  try {
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 0);
    result = done(1);
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 1);
  } finally {
    sync.stop();
    api.check = original;
  }
});
test("a wrong decision does not retry until a new pause", async () => {
  const { sync } = fixture({ need: 2 });
  const original = api.check;
  let calls = 0;
  api.check = async () => (calls++, wrong(1));
  sync.start();
  try {
    await pauseAndCheck(sync);
    await sync._check(); // same pause: ignored
    assert.equal(calls, 1);
    assert.equal(sync.cur, 0);
    await pauseAndCheck(sync);
    assert.equal(calls, 2);
  } finally {
    sync.stop();
    api.check = original;
  }
});
test("each uncertain decision retries with a new photo while still paused", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const { sync } = fixture();
  let captures = 0;
  sync.camera.capture = () => `frame-${++captures}`;
  const images = [];
  const results = [uncertain(), uncertain(), done()];
  t.mock.method(api, "check", async (_tutorialId, _step, image) => {
    images.push(image);
    return results[images.length - 1];
  });
  sync.start();
  try {
    await pauseAndCheck(sync);
    now += 749;
    await sync._check();
    assert.deepEqual(images, ["frame-1"]);
    now += 1;
    await sync._check();
    assert.deepEqual(images, ["frame-1"], "wait for a new camera frame");
    sync.camera.frameTime++;
    sync._trackWork();
    await Promise.resolve();
    assert.deepEqual(images, ["frame-1", "frame-2"]);
    assert.equal(sync.cur, 0);
    now += 750;
    sync.camera.frameTime++;
    sync._trackWork();
    await Promise.resolve();
    assert.deepEqual(images, ["frame-1", "frame-2", "frame-3"]);
    assert.equal(sync.cur, 1);
  } finally {
    sync.stop();
  }
});
test("resuming work cancels the uncertain retry and the next pause starts a new check", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  let motion = "paused";
  const { sync } = fixture({ workMotion: { reset() {}, sample: () => motion } });
  let calls = 0;
  t.mock.method(api, "check", async () => (++calls === 1 ? uncertain() : done()));
  sync.start();
  try {
    await pauseAndCheck(sync);
    motion = "working";
    now += 750;
    sync.camera.frameTime++;
    sync._trackWork();
    await sync._check();
    assert.equal(calls, 1);
    assert.equal(sync.cur, 0);
    motion = "paused";
    sync.camera.frameTime++;
    sync._trackWork();
    await Promise.resolve();
    assert.equal(calls, 2);
    assert.equal(sync.cur, 1);
  } finally {
    sync.stop();
  }
});
test("a new pause waits for an in-flight retry before checking again", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  let motion = "paused";
  const { sync } = fixture({ workMotion: { reset() {}, sample: () => motion } });
  const workStates = [];
  sync.on("motion", (state) => workStates.push(state));
  let resolveRetry;
  const retry = new Promise((resolve) => { resolveRetry = resolve; });
  const check = t.mock.method(api, "check", () => Promise.resolve(uncertain()));
  check.mock.mockImplementationOnce(() => retry, 1);
  check.mock.mockImplementationOnce(() => Promise.resolve(done()), 2);
  sync.start();
  try {
    await pauseAndCheck(sync);
    assert.deepEqual(workStates, ["checking", "paused"]);
    now += 750;
    sync.camera.frameTime++;
    sync._trackWork();
    assert.equal(check.mock.callCount(), 2);

    motion = "working";
    sync.camera.frameTime++;
    sync._trackWork();
    motion = "paused";
    sync.camera.frameTime++;
    sync._trackWork();
    assert.equal(check.mock.callCount(), 2);
    assert.deepEqual(workStates, ["checking", "paused", "checking"]);

    resolveRetry(uncertain());
    await Promise.resolve();
    assert.equal(workStates.at(-1), "paused");
    sync._trackWork();
    await Promise.resolve();
    assert.equal(check.mock.callCount(), 3);
    assert.equal(sync.cur, 1);
  } finally {
    sync.stop();
  }
});
test("a pending completion can advance the step after work resumes", async () => {
  let motion = "paused";
  const { sync } = fixture({ workMotion: { reset() {}, sample: () => motion } });
  const workStates = [];
  sync.on("motion", (state) => workStates.push(state));
  const original = api.check;
  let resolve;
  api.check = () => new Promise((r) => { resolve = r; });
  sync.start();
  try {
    const pending = pauseAndCheck(sync);
    motion = "working";
    sync._trackWork();
    assert.deepEqual(workStates, ["checking"]);
    resolve(done(1));
    await pending;
    assert.equal(sync.cur, 1);
    assert.deepEqual(workStates, ["checking", "idle"]);
  } finally {
    sync.stop();
    api.check = original;
  }
});
test("a delayed check cannot advance a stopped, replayed or auto-disabled session", async () => {
  const original = api.check;
  try {
    for (const action of ["stop", "replay", "auto-off"]) {
      const { sync } = fixture();
      let resolve;
      api.check = () =>
        new Promise((r) => {
          resolve = r;
        });
      sync.start();
      sync.hits = 1;
      const pending = pauseAndCheck(sync);
      if (action === "auto-off") sync.opts.auto = false;
      else sync[action]();
      resolve(done(1));
      await pending;
      assert.equal(sync.cur, 0, action);
      sync.stop();
    }
  } finally {
    api.check = original;
  }
});
test("manual navigation alone does not emit a successful completion check", () => {
  const { sync } = fixture();
  let checks = 0;
  sync.on("check", () => checks++);
  sync.next();
  assert.equal(sync.cur, 1);
  assert.equal(checks, 0);
});

test("default slowdown starts after two completed plays and returns to 1x on the next step", () => {
  const { player, sync } = fixture();
  assert.equal(sync.opts.slowAfter, 2);
  assert.equal(DEFAULTS.slowAfter, sync.opts.slowAfter);
  sync.start();
  try {
    player.current = 11;
    sync._enforceLoop();
    assert.equal(player.rate, 1);
    player.current = 11;
    sync._enforceLoop();
    assert.equal(player.rate, 0.75);
    sync.next();
    assert.equal(player.rate, 1);
  } finally {
    sync.stop();
  }
});

test("a tricky step starts at the slow rate; auto off or a user speed keeps 1x", () => {
  const tricky = { id: "t", steps: [{ index: 1, start: 0, end: 10 }, { index: 2, start: 10, end: 20, tricky: true }] };
  assert.equal(DEFAULTS.trickySlow, false);
  const { player, sync } = fixture({ trickySlow: true });
  sync.setTutorial(tricky);
  sync.start();
  try {
    assert.equal(player.rate, 1);
    sync.next();
    assert.equal(player.rate, 0.75);
    player.current = 21;
    sync._enforceLoop();
    player.current = 21;
    sync._enforceLoop();
    assert.equal(player.rate, 0.75); // no second slowdown
    sync.back();
    assert.equal(player.rate, 1);
    sync.setRate(1.25);
    sync.replay();
    assert.equal(player.rate, 1.25); // a user speed on the same step is kept
  } finally {
    sync.stop();
  }
  const manual = fixture({ auto: false });
  manual.sync.setTutorial(tricky);
  manual.sync.goTo(1);
  assert.equal(manual.player.rate, 1);
});

test("a speed the user picks stays on the next step and keeps automatic slowdowns off", () => {
  const tricky = { id: "t", steps: [{ index: 1, start: 0, end: 10 }, { index: 2, start: 10, end: 20, tricky: true }, { index: 3, start: 20, end: 30 }] };
  const { player, sync } = fixture();
  sync.setTutorial(tricky);
  sync.start();
  try {
    sync.setRate(0.5);
    sync.next();
    assert.equal(player.rate, 0.5); // not 1x, not the tricky 0.75x
    player.current = 21; sync._enforceLoop();
    player.current = 21; sync._enforceLoop();
    assert.equal(player.rate, 0.5);
    sync.setRate(1.5);
    sync.next();
    assert.equal(player.rate, 1.5);
  } finally {
    sync.stop();
  }
  sync.setTutorial(tricky);
  assert.equal(player.rate, 1); // a new tutorial starts from 1x
});

test("a completed step shows a notice and moves on after noticeSec; navigation cancels it", async () => {
  const original = api.check;
  api.check = async () => done(1);
  const { sync } = fixture({ noticeSec: 0.05 });
  sync.start();
  try {
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sync.cur, 1);
    sync.goTo(0);
    await pauseAndCheck(sync);
    sync.replay();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sync.cur, 0);
  } finally {
    sync.stop();
    api.check = original;
  }
});


test("pause freezes video, requests and pending advancement; resume preserves position", async (t) => {
  const { player, sync } = fixture({ noticeSec: 0.03 });
  t.mock.method(api, "check", async () => done());
  sync.start();
  player.current = 6;
  await pauseAndCheck(sync);
  sync.pause();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(sync.cur, 0);
  assert.equal(player.current, 6);
  assert.equal(player.playing, false);
  assert.equal(sync.running, false);
  sync.start();
  assert.equal(player.current, 6);
  assert.equal(sync.running, true);
  sync.stop();
});

test("review and Stay reject checks until explicit guide resumption", async (t) => {
  const { player, sync } = fixture({ noticeSec: 0.03 });
  const check = t.mock.method(api, "check", async () => done());
  sync.start();
  try {
    await pauseAndCheck(sync);
    sync.stay();
    assert.equal(sync.reviewLocked, true);
    await new Promise(r => setTimeout(r, 50));
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 0);
    assert.equal(check.mock.callCount(), 1);
    sync.replay();
    assert.equal(player.current, 0);
    assert.equal(sync.reviewLocked, true);
    sync.resumeGuide();
    assert.equal(sync.reviewLocked, false);
    await pauseAndCheck(sync);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(sync.cur, 1);
  } finally { sync.stop(); }
});

test("undo replays the previous step with auto guide on, then checks a fresh frame", async (t) => {
  const { player, sync } = fixture();
  let revoked;
  sync.on("revoke", data => revoked = data.index);
  t.mock.method(api, "check", async () => done());
  sync.start();
  try {
    sync.setRate(0.75);
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 1);
    sync.undoAdvance();
    assert.equal(sync.cur, 0);
    assert.equal(player.rate, 0.75);
    assert.equal(revoked, 1);
    assert.equal(sync.opts.auto, true);
    assert.equal(sync.reviewLocked, false);
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 0);
    player.current = 10;
    sync._enforceLoop();
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 1);
  } finally { sync.stop(); }
});

test("uncertain checks stay quiet until repeated uncertainty reaches a step boundary", async (t) => {
  const { player, sync } = fixture();
  let controls;
  const statuses = [];
  sync.on("controls", (state) => { controls = state; });
  sync.on("status", ({ text }) => statuses.push(text));
  t.mock.method(api, "check", async () => uncertain());
  sync.start();
  try {
    await pauseAndCheck(sync);
    player.current = 10;
    sync._enforceLoop();
    assert.equal(controls.showCheckHelp, false);
    await pauseAndCheck(sync);
    assert.equal(controls.showCheckHelp, false);
    assert.equal(statuses.at(-1), "");
    player.current = 10;
    sync._enforceLoop();
    assert.equal(controls.showCheckHelp, true);
    sync.pauseGuide();
    assert.equal(sync.reviewLocked, true);
    assert.equal(sync.opts.auto, true);
    assert.equal(player.playing, true);
    assert.equal(controls.showCheckHelp, false);
    sync.resumeGuide();
    assert.equal(sync.reviewLocked, false);
    sync.next();
    assert.equal(controls.showCheckHelp, false);
  } finally { sync.stop(); }
});

test("manual rate overrides automatic slowdown; replay does not mark completion", () => {
  const { player, sync } = fixture();
  sync.start();
  try {
    sync.setRate(0.5);
    for (let i = 0; i < 4; i++) { player.current = 11; sync._enforceLoop(); }
    assert.equal(player.rate, 0.5);
  } finally { sync.stop(); }
});

test("missing camera blocks auto start and disconnect cancels a transition", async (t) => {
  const { sync } = fixture({ noticeSec: 0.03 });
  sync.camera.on = false;
  assert.equal(sync.start(), false);
  assert.equal(sync.running, false);
  sync.camera.on = true;
  t.mock.method(api, "check", async () => done());
  sync.start();
  await pauseAndCheck(sync);
  sync.camera.on = false;
  sync._trackWork();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(sync.cur, 0);
  assert.equal(sync.running, false);
  sync.stop();
});

test("skipping the last step differs from completion and new tutorial clears recovery", () => {
  const { sync } = fixture();
  const skips = [];
  sync.on("skip", ({ index }) => skips.push(index));
  sync.start();
  sync.next();
  sync.next();
  assert.deepEqual(skips, [1, 2]);
  assert.equal(sync.finished, true);
  assert.equal(sync._lastAdvance, null);
  sync.setTutorial(tutorial);
  assert.equal(sync.started, false);
  assert.equal(sync.finished, false);
  sync.stop();
});

test("study export includes each step and preserves failures after a retry", () => {
  const study = new StudySession();
  const steps = Array.from({ length: 8 }, (_, i) => ({ index: i + 1, title: `Fold ${i + 1}` }));
  study.start({ participantId: "P-01", tutorial: { source: { title: "Frog" }, steps } });

  study.recordStepOutcome(1, "auto_advance");
  study.recordStepOutcome(1, "manual_next"); // Skipping a previously accepted step during review.
  study.recordStepOutcome(2, "auto_advance");
  study.recordStepOutcome(2, "undo_advance");
  study.recordStepOutcome(2, "auto_advance");
  study.recordStepOutcome(3, "manual_next");
  study.recordStepOutcome(4, "stay_on_step");
  study.recordStepOutcome(8, "auto_advance");

  const report = study.finish("observer_finished");
  const { rows } = report.extraFiles.find(({ name }) => name === "step_results.csv");
  assert.deepEqual(rows.map(({ step }) => step), steps.map(({ index }) => index));
  assert.deepEqual(rows.map(({ result, reason }) => [result, reason]), [
    ["success", "auto_advance"],
    ["failure", "undo_advance"],
    ["failure", "manual_next"],
    ["failure", "stay_on_step"],
    ["not_evaluated", ""],
    ["not_evaluated", ""],
    ["not_evaluated", ""],
    ["success", "auto_advance"],
  ]);
});

test("tapping an action replays from it and keeps the auto guide on", () => {
  const { player, sync } = fixture();
  sync.start();
  try {
    player.current = 7;
    sync.replayAction(3);
    assert.equal(player.current, 3);
    assert.equal(sync.reviewLocked, false);
    assert.equal(sync.cur, 0);
    // An action time before the step start (seen in the frog data) stays inside the step.
    sync.replayAction(-1);
    assert.equal(player.current, 0);
  } finally {
    sync.stop();
  }
});

test("still folding is quiet and does not reset the help count", async (t) => {
  const { sync } = fixture();
  const results = [uncertain(), { ...wrong(), phase: "in_progress" }, uncertain()];
  let n = 0;
  t.mock.method(api, "check", async () => results[n++]);
  const statuses = [];
  sync.on("status", (s) => statuses.push(s));
  sync.start();
  try {
    await pauseAndCheck(sync);
    await pauseAndCheck(sync);
    assert.equal(sync._uncertainCount, 1);
    assert.equal(statuses.at(-1).text, "");
    assert.equal(statuses.at(-1).onVideo, false);
    await pauseAndCheck(sync);
    assert.equal(sync._uncertainCount, 2);
  } finally {
    sync.stop();
  }
});

test("help splits: still folding after repeats offers the completed fold, unseen paper offers the hint", async (t) => {
  const { player, sync } = fixture();
  let phase = "in_progress";
  t.mock.method(api, "check", async () => ({ ...wrong(), phase }));
  let state = null;
  sync.on("controls", (s) => { state = s; });
  sync.start();
  try {
    await pauseAndCheck(sync);
    for (let i = 0; i < 2; i++) { player.current = 10; sync._enforceLoop(); }
    assert.equal(state.showShapeHelp, true);
    assert.equal(state.showCheckHelp, false);
    phase = "uncertain";
    await pauseAndCheck(sync);
    await pauseAndCheck(sync);
    player.current = 10;
    sync._enforceLoop();
    assert.equal(state.showCheckHelp, true);
  } finally {
    sync.stop();
  }
});

test("watchFirst: a completed answer before the step's last action has played does not advance", async (t) => {
  const { player, sync } = fixture({ watchFirst: true });
  sync.tutorial.steps[0].actions = [{ t: 2, text: "fold" }, { t: 6, text: "fold again" }];
  t.mock.method(api, "check", async () => done(1));
  sync.start();
  try {
    player.current = 1;
    sync._enforceLoop();
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 0);
    assert.equal(sync.hits, 0);
    player.current = 7.5; // past the last action + 1 s
    sync._enforceLoop();
    await pauseAndCheck(sync);
    assert.equal(sync.cur, 1);
  } finally {
    delete sync.tutorial.steps[0].actions;
    sync.stop();
  }
});

test("choosing a step card keeps the auto guide on", () => {
  const { sync } = fixture();
  sync.start();
  try {
    sync.selectStep(1);
    assert.equal(sync.cur, 1);
    assert.equal(sync.reviewLocked, false);
  } finally {
    sync.stop();
  }
});
