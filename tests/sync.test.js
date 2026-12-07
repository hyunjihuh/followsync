import test from "node:test";
import assert from "node:assert/strict";
import { Sync } from "../frontend/js/sync.js";
import { api } from "../frontend/js/api.js";
const tutorial = {
  id: "fixture",
  steps: [
    { index: 1, start: 0, end: 10 },
    { index: 2, start: 10, end: 20 },
  ],
};
function fixture() {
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
  };
  const camera = { on: true, capture: () => "data:image/jpeg;base64,fixture" };
  const sync = new Sync(player, camera);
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
test("two consecutive completed checks advance; incomplete resets the streak", async () => {
  const { sync } = fixture();
  const original = api.check;
  let complete = true;
  api.check = async () => ({ completed: complete, confidence: 0.9 });
  sync.start();
  try {
    await sync._check();
    assert.equal(sync.cur, 0);
    assert.equal(sync.hits, 1);
    complete = false;
    await sync._check();
    assert.equal(sync.hits, 0);
    complete = true;
    await sync._check();
    await sync._check();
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
      const pending = sync._check();
      if (action === "auto-off") sync.opts.auto = false;
      else sync[action]();
      resolve({ completed: true, confidence: 1 });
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
