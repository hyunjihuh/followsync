// Playback sync: loop the current step until it is confirmed done, then move on.
// Owner: 단계 연동. UI only listens to the events below.
//
// Events (sync.on(name, fn)):
//   step    {index, step}            current step changed
//   check   {result, hits, step}     a check came back
//   status  {state, text}            'idle' | 'running' | 'checking' | 'done' | 'error'

import { api } from "./api.js";

export class Sync {
  constructor(player, camera, opts = {}) {
    this.player = player;
    this.camera = camera;
    this.opts = { gap: 2.5, need: 2, auto: true, endBehavior: "loop", ...opts };
    this.tutorial = null;
    this.cur = 0; // 0-based index into tutorial.steps
    this.hits = 0; // consecutive "completed" answers
    this.running = false;
    this.busy = false;
    this.handlers = {};
    this._session = 0; // Invalidate in-flight checks after stop/restart.
    this._loopTimer = null;
    this._checkTimer = null;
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

  setTutorial(t) {
    this.stop();
    this.tutorial = t;
    this.cur = 0;
    this.emit("step", { index: this.cur, step: this.step });
  }

  start() {
    if (!this.tutorial || this.running) return;
    this._session++;
    this.running = true;
    this.goTo(this.cur);
    this.player.play();
    // keep playback inside the current segment
    this._loopTimer = setInterval(() => this._enforceLoop(), 250);
    // ask the AI on a fixed beat
    this._checkTimer = setInterval(() => this._check(), this.opts.gap * 1000);
    this.emit("status", { state: "running", text: "Following along" });
  }

  stop() {
    this._session++;
    this.running = false;
    clearInterval(this._loopTimer);
    clearInterval(this._checkTimer);
    this.player.pause();
    this.emit("status", { state: "idle", text: "Stopped" });
  }

  goTo(i) {
    if (!this.tutorial) return;
    this._session++; // Navigation also invalidates a check for a replayed step.
    this.cur = Math.max(0, Math.min(i, this.tutorial.steps.length - 1));
    this.hits = 0;
    this.player.seek(this.step.start);
    if (this.running) this.player.play();
    this.emit("step", { index: this.cur, step: this.step });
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

  _enforceLoop() {
    if (!this.running || !this.step) return;
    if (this.player.time() >= this.step.end) {
      this.emit("segment-end", { step: this.step });
      if (this.opts.endBehavior === "pause") {
        this.player.seek(this.step.end);
        this.player.pause();
      } else this.player.seek(this.step.start);
    }
  }

  async _check() {
    if (!this.running || !this.opts.auto || this.busy || !this.camera.on)
      return;
    const image = this.camera.capture();
    if (!image) return;
    this.busy = true;
    const step = this.step;
    const session = this._session;
    this.emit("status", { state: "checking", text: "Checking your paper…" });
    try {
      const result = await api.check(this.tutorial.id, step.index, image);
      if (
        !this.running ||
        !this.opts.auto ||
        !this.camera.on ||
        session !== this._session ||
        step !== this.step
      )
        return; // user moved on meanwhile
      this.hits = result.completed ? this.hits + 1 : 0;
      this.emit("check", { result, hits: this.hits, step });
      if (this.hits >= this.opts.need) this.next();
      else
        this.emit("status", {
          state: "running",
          text: result.completed ? "Looks done, confirming…" : "Keep going",
        });
    } catch (e) {
      if (this.running && session === this._session)
        this.emit("status", { state: "error", text: e.message });
    } finally {
      this.busy = false;
    }
  }
}
