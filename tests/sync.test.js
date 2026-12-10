import test from "node:test";
import assert from "node:assert/strict";
import { Sync } from "../frontend/js/sync.js";
import { api } from "../frontend/js/api.js";
import { DEFAULTS } from "../frontend/js/dev-settings.js";
import { WorkMotion } from "../frontend/js/work-motion.js";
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
  const sync = new Sync(player, camera, { workMotion: stillHands, noticeSec: 0, ...opts });
  sync.setTutorial(tutorial);
  return { player, sync };
}
test("segment end loops by default, holds in pause mode and resumes on navigation", () => {
  const { player, sync } = fixture();
  sync.start();
  try {
    player.current = 11;
    sync._enforceLoop();
    assert.equal(player.current, 0);
    sync.opts.endBehavior = "pause";
    player.current = 11;
    sync._enforceLoop();
    assert.equal(player.current, 10);
    assert.equal(player.playing, false);
    assert.equal(sync.running, true);
    sync.next();
    assert.equal(player.current, 10);
    assert.equal(player.playing, true);
  } finally {
    sync.stop();
  }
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
test("a check waits for 250 ms of pause and resumed motion starts the wait over", async (t) => {
  let now = 1000;
  let hands = [];
  t.mock.method(performance, "now", () => now);
  const pixels = new Uint8ClampedArray(48 * 36 * 4);
  globalThis.document = {
    createElement: () => ({
      getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }) }),
    }),
  };
  t.after(() => { delete globalThis.document; });

  const { sync } = fixture();
  sync.camera.drawFrame = () => true;
  sync.workMotion = new WorkMotion(sync.camera);
  sync.workMotion.landmarker = { detectForVideo: () => ({ landmarks: hands }) };
  const check = t.mock.method(api, "check", async () => wrong());
  const hand = (x) => Array.from({ length: 21 }, () => ({ x, y: 0.5 }));
  const observe = (elapsed, landmarks = hands) => {
    now += elapsed;
    hands = landmarks;
    sync.camera.frameTime++;
    sync._trackWork();
    return sync._workState;
  };

  sync.start();
  try {
    assert.equal(observe(0, [hand(0.3)]), "waiting");
    assert.equal(observe(125, [hand(0.4)]), "working");
    assert.equal(observe(125, []), "working", "one missed hand frame is too short");
    assert.equal(observe(125, [hand(0.5)]), "working", "motion cancels the pending pause");
    assert.equal(observe(125), "working");
    assert.equal(observe(249), "working");
    now++;
    sync._trackWork();
    assert.equal(check.mock.callCount(), 0, "wait for a fresh frame at the threshold");
    assert.equal(observe(0), "paused");
    await Promise.resolve();
    assert.equal(check.mock.callCount(), 1);
  } finally {
    sync.stop();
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
  let resolveRetry;
  const retry = new Promise((resolve) => { resolveRetry = resolve; });
  const check = t.mock.method(api, "check", () => Promise.resolve(uncertain()));
  check.mock.mockImplementationOnce(() => retry, 1);
  check.mock.mockImplementationOnce(() => Promise.resolve(done()), 2);
  sync.start();
  try {
    await pauseAndCheck(sync);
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

    resolveRetry(uncertain());
    await Promise.resolve();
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
  const original = api.check;
  let resolve;
  api.check = () => new Promise((r) => { resolve = r; });
  sync.start();
  try {
    const pending = pauseAndCheck(sync);
    motion = "working";
    sync._trackWork();
    resolve(done(1));
    await pending;
    assert.equal(sync.cur, 1);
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
