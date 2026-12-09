import test from "node:test";
import assert from "node:assert/strict";
import { Sync } from "../frontend/js/sync.js";
import { api } from "../frontend/js/api.js";
import { DEFAULTS } from "../frontend/js/dev-settings.js";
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
const notDone = (step = 1) => ({ completed: false, phase: "folding", matched_step_index: step, confidence: 0.9 });
// One check per pause: simulate the user pausing again before each call.
function pauseAndCheck(sync) {
  sync._workState = "paused";
  sync._checkedPause = false;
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
  const camera = { on: true, capture: () => "data:image/jpeg;base64,fixture" };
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
  api.check = async () => (complete ? done(1) : notDone(1));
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
test("only one check is sent per pause", async () => {
  const { sync } = fixture({ need: 2 });
  const original = api.check;
  let calls = 0;
  api.check = async () => (calls++, notDone(1));
  sync.start();
  try {
    await pauseAndCheck(sync);
    await sync._check(); // same pause: ignored
    assert.equal(calls, 1);
  } finally {
    sync.stop();
    api.check = original;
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
