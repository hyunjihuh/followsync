// Playback sync: loop the current step until it is confirmed done, then move on.
// Owner: step sync. UI only listens to the events below.
//
// Checks are triggered by work motion (from feature/motion): when the work area
// goes still ("paused"), one photo is sent. An uncertain decision can trigger
// another check while the work area remains still.
//
// Events (sync.on(name, fn)):
//   step         {index, step}            current step changed
//   check        {result, hits, step}     a check came back
//   status       {state, text}            'idle' | 'running' | 'checking' | 'done' | 'error'
//   motion       state                    work-area activity or active check for the camera panel
//   segment-end  {step}                   playback reached the end of the current step

import { api } from "./api.js";
import { WorkMotion } from "./work-motion.js";

const MOTION_INTERVAL_MS = 125;
const UNCERTAIN_RETRY_MS = 750;

export class Sync {
  constructor(player, camera, opts = {}) {
    this.player = player;
    this.camera = camera;
    // slowAfter/slowRate: slow down after this many loops of an unfinished step.
    // noticeSec: show "step N done" this long before moving on. mirrorOk: sent to the judge.
    this.opts = {
      need: 1, auto: true, endBehavior: "loop",
      slowAfter: 2, slowRate: 0.75, noticeSec: 2, mirrorOk: true,
      ...opts,
    };
    this.loops = 0; // loops of the current step since it started
    this.slowed = false;
    this._noticeTimer = null;
    this.workMotion = this.opts.workMotion ?? new WorkMotion(camera); // injectable for tests
    this.tutorial = null;
    this.cur = 0; // 0-based index into tutorial.steps
    this.hits = 0; // consecutive "completed" answers
    this.running = false;
    this.handlers = {};
    this._loopTimer = null;
    this._motionTimer = null;
    this._checkGeneration = 0; // bumped when checks are reset after navigation, stop, or camera changes
    this._pendingCheckGeneration = null;
    this._workState = "idle";
    this._displayedWorkState = "idle";
    this._checkedFrameTime = null; // last frame sent during this pause
    this._retryAt = 0;
  }

  on(name, fn) {
    (this.handlers[name] ||= []).push(fn);
    return this;
  }
  emit(name, data) {
    (this.handlers[name] || []).forEach((fn) => fn(data));
  }

  get step() {
    return this.tutorial?.steps[this.cur];
  }

  get busy() {
    return this._pendingCheckGeneration !== null;
  }

  setTutorial(t) {
    this.stop();
    this.tutorial = t;
    this.cur = 0;
    this.emit("step", { index: this.cur, step: this.step });
  }

  start() {
    if (this.running || !this.step) return;
    this.running = true;
    this.goTo(this.cur);
    this.player.play();
    // keep playback inside the current segment
    this._loopTimer = setInterval(() => this._enforceLoop(), 250);
    // watch the work area; a check is sent when the hands pause
    this._motionTimer = setInterval(() => this._trackWork(), MOTION_INTERVAL_MS);
    this._showPlaybackStatus();
  }

  stop() {
    this.running = false;
    this._cancelNotice();
    this.resetChecks();
    clearInterval(this._loopTimer);
    clearInterval(this._motionTimer);
    this.player.pause();
    this.emit("status", { state: "idle", text: "Stopped" });
  }

  goTo(i) {
    if (!this.tutorial?.steps.length) return;
    this._cancelNotice();
    this.loops = 0;
    if (this.slowed) {
      this.slowed = false;
      this.player.setRate(1);
      this.emit("rate", 1);
    }
    this.cur = Math.max(0, Math.min(i, this.tutorial.steps.length - 1));
    this.resetChecks(); // navigation also invalidates a check for a replayed step
    this.player.seek(this.step.start);
    if (this.running) this.player.play();
    this.emit("step", { index: this.cur, step: this.step });
    if (this.running) this._showPlaybackStatus();
  }

  next() {
    if (this.cur >= this.tutorial.steps.length - 1) {
      this.stop();
      this.emit("status", { state: "done", text: "All steps done" });
      return;
    }
    this.goTo(this.cur + 1);
  }

  back() {
    this.goTo(this.cur - 1);
  }
  replay() {
    this.goTo(this.cur);
  }

  resetChecks() {
    this.hits = 0;
    this._checkGeneration++;
    this._checkedFrameTime = null;
    this._retryAt = 0;
    this.workMotion.reset();
    this._workState = "idle";
    this._showWorkStatus();
  }

  setAuto(enabled) {
    this.opts.auto = enabled;
    this.resetChecks();
    if (this.running) this._showPlaybackStatus();
  }

  _showPlaybackStatus() {
    const text = this.opts.auto ? "Following step" : "Manual playback · Step";
    this.emit("status", { state: "running", text: `${text} ${this.step.index}` });
  }

  _enforceLoop() {
    if (!this.running || !this.step) return;
    if (this.player.time() >= this.step.end) {
      this.emit("segment-end", { step: this.step });
      if (this.opts.endBehavior === "pause") {
        this.player.seek(this.step.end);
        this.player.pause();
      } else {
        this.player.seek(this.step.start);
        this._countLoop();
      }
    }
  }

  // An unfinished step looped once more; slow down after opts.slowAfter loops.
  _countLoop() {
    if (!this.opts.auto || this._noticeTimer) return;
    this.loops++;
    const { slowAfter, slowRate } = this.opts;
    if (!this.slowed && slowAfter > 0 && this.loops >= slowAfter && slowRate < 1) {
      this.slowed = true;
      this.player.setRate(slowRate);
      this.emit("rate", slowRate);
      this.emit("status", { state: "running", text: `Playing slower · ${slowRate}×` });
    }
  }

  _cancelNotice() {
    clearTimeout(this._noticeTimer);
    this._noticeTimer = null;
  }

  // Completed: tell the user, then move on after opts.noticeSec.
  _complete() {
    const done = this.step.index;
    const last = this.cur >= this.tutorial.steps.length - 1;
    if (!this.opts.noticeSec || last) return this.next();
    this.emit("status", { state: "running", text: `Step ${done} done → moving to step ${done + 1}` });
    this._noticeTimer = setTimeout(() => {
      this._noticeTimer = null;
      if (this.running) this.next();
    }, this.opts.noticeSec * 1000);
  }

  _showWorkStatus() {
    const state = this._pendingCheckGeneration === this._checkGeneration
      ? "checking"
      : this._workState;
    if (state === this._displayedWorkState) return;
    this._displayedWorkState = state;
    this.emit("motion", state);
  }

  _trackWork() {
    if (!this.running || !this.opts.auto || !this.step || !this.camera.on) {
      if (this._workState !== "idle") {
        this.resetChecks();
        if (this.running) this._showPlaybackStatus();
      }
      return;
    }

    const state = this.workMotion.sample();
    if (this._workState === "paused" && state !== "paused") {
      this._checkedFrameTime = null;
      this._retryAt = 0;
      if (!this.busy && !this._noticeTimer) this._showPlaybackStatus();
    }
    this._workState = state;
    if (state === "paused") void this._check();
    this._showWorkStatus();
  }

  async _check() {
    if (this._workState !== "paused" || this.busy || this._noticeTimer) return;
    const frameTime = this.camera.frameTime;
    if (this._checkedFrameTime !== null && (
      !this._retryAt || performance.now() < this._retryAt || frameTime === this._checkedFrameTime
    )) return;
    const image = this.camera.capture();
    if (!image) return;
    this._checkedFrameTime = frameTime;
    this._retryAt = 0;
    const tutorialId = this.tutorial.id;
    const step = this.step;
    const generation = this._checkGeneration;
    this._pendingCheckGeneration = generation;
    this._showWorkStatus();
    this.emit("status", { state: "checking", text: "Checking your paper…" });
    try {
      const result = await api.check(tutorialId, step.index, image, { mirrorOk: this.opts.mirrorOk });
      if (!this.running || !this.opts.auto || generation !== this._checkGeneration || step !== this.step
          || !this.camera.on) return;
      const confirmed =
        result.completed && result.phase === "completed" && result.matched_step_index === step.index;
      this.hits = confirmed ? this.hits + 1 : 0;
      this.emit("check", { result, hits: this.hits, step });
      if (this.hits >= this.opts.need) {
        this._complete();
        return;
      }
      let text = result.reason || "Waiting for a clear match";
      if (result.phase === "uncertain" && result.matched_step_index === step.index) {
        text = `Step ${step.index} · Uncertain`;
        if (this._workState === "paused" && this._checkedFrameTime !== null) {
          this._retryAt = performance.now() + UNCERTAIN_RETRY_MS;
        }
      }
      if (result.phase === "wrong") text = `Step ${step.index} · Wrong`;
      if (confirmed) text = `Step ${step.index} · Complete`;
      if (confirmed) text += ` (${this.hits}/${this.opts.need})`;
      this.emit("status", { state: "running", text });
    } catch (e) {
      if (this.running && generation === this._checkGeneration) {
        this.hits = 0;
        this.emit("status", { state: "error", text: e.message });
      }
    } finally {
      this._pendingCheckGeneration = null;
      this._showWorkStatus();
    }
  }
}
