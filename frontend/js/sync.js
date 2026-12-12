// Playback sync: loop the current step until it is confirmed done, then move on.
// Owner: step sync. UI only listens to the events below.
//
// Checks are triggered by work motion (from feature/motion): when the work area
// goes still ("paused"), one photo is sent. An uncertain decision can trigger
// another check while the work area remains still.
//
// Events (sync.on(name, fn)):
//   step         {index, step}            current step changed
//   check        {result, hits, step}     a response was used for guidance
//   check-request / check-response       the sent frame and request lifecycle
//   status       {state, text}            'idle' | 'running' | 'checking' | 'done' | 'error'
//   motion       state                    work-area activity or active check for the camera panel
//   segment-end  {step}                   playback reached the end of the current step

import { api } from "./api.js";
import { WorkMotion } from "./work-motion.js";

const MOTION_INTERVAL_MS = 125;
const UNCERTAIN_RETRY_MS = 750;
const UNCERTAIN_HELP_COUNT = 2;

export class Sync {
  constructor(player, camera, opts = {}) {
    this.player = player;
    this.camera = camera;
    // slowAfter/slowRate: slow down after this many loops of an unfinished step.
    // noticeSec: show "step N done" this long before moving on. undoSec: how long "I'm not done yet" stays after moving on. mirrorOk: sent to the judge.
    this.opts = {
      need: 1, auto: true,
      slowAfter: 2, slowRate: 0.75, noticeSec: 3, undoSec: 8, mirrorOk: true,
      // trickySlow: a step the analysis marked tricky (hard fold technique) starts at slowRate.
      // Tricky pre-slowdown is off by default (12/11, future work): the loop already waits, and slowing
      // every tricky step adds viewing time to both measures. Slowing after 2 unfinished loops stays on.
      trickySlow: false,
      // watchFirst: a step cannot be completed before its video has played up to its last action once
      // (pilot 12/12: right after moving on, the unchanged paper was judged done within 1-5 s).
      watchFirst: true,
      ...opts,
    };
    this.loops = 0; // loops of the current step since it started
    this._watched = false; // the current step's video has played up to its last action once
    this.slowed = false;
    this._noticeTimer = null;
    this._holdingForNotice = false;
    this.workMotion = this.opts.workMotion ?? new WorkMotion(camera); // injectable for tests
    this.tutorial = null;
    this.cur = 0; // 0-based index into tutorial.steps
    this.hits = 0; // consecutive "completed" answers
    this.running = false;
    this.started = false;
    this.finished = false;
    this.reviewLocked = false;
    this._lastAdvance = null;
    this._replayBeforeCheck = false;
    this.recovering = false;
    this._uncertainCount = 0;
    this._showCheckHelp = false;   // can't see the paper: placement hint + manual next
    this._showShapeHelp = false;   // still folding after repeats: offer the completed fold
    this._lastPhase = null;
    this._manualRate = false;
    this._userRate = null; // a speed the user picked; kept across steps for the whole tutorial
    this._rate = 1;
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
    this._userRate = null;
    this._resetPlayback();
    this.tutorial = t;
    this.cur = 0;
    this.emit("step", { index: this.cur, step: this.step });
  }

  // Pause/resume shares one lifecycle for the video, checks and transition timer.
  start() {
    if (this.running || !this.step) return false;
    if (this.opts.auto && !this.camera.on) {
      this.emit("status", { state: "idle", text: "Connect a camera to start auto guide, or turn it off in Settings." });
      return false;
    }
    if (this.finished) {
      this.finished = false;
      this.started = false;
      this.cur = 0;
      this.reviewLocked = false;
      this._replayBeforeCheck = false;
      this.recovering = false;
      this._lastAdvance = null;
      this._resetPlayback();
      this.emit("restart", {});
      this.emit("step", { index: this.cur, step: this.step });
    }
    if (!this.started) {
      this.player.seek(this.step.start);
      this._trickySlow();
    }
    this.started = true;
    this.running = true;
    this.resetChecks();
    this.player.play();
    this._loopTimer = setInterval(() => this._enforceLoop(), 250);
    this._motionTimer = setInterval(() => this._trackWork(), MOTION_INTERVAL_MS);
    this._showPlaybackStatus();
    this._controls();
    return true;
  }

  pause(text = "Paused · Auto guide is paused too") {
    this.running = false;
    this._cancelNotice();
    this.resetChecks();
    clearInterval(this._loopTimer);
    clearInterval(this._motionTimer);
    this.player.pause();
    this.emit("status", { state: "idle", text });
    this._controls();
  }

  stop() {
    this.pause("Stopped");
    this.started = false;
    this.finished = false;
    this.reviewLocked = false;
    this._lastAdvance = null;
    this._replayBeforeCheck = false;
    this.recovering = false;
    this._controls();
  }

  _controls() {
    this.emit("controls", {
      started: this.started, running: this.running, finished: this.finished,
      auto: this.opts.auto, reviewing: this.reviewLocked,
      notice: this._noticeTimer !== null, canUndo: !!this._lastAdvance,
      loops: this.loops, checkingAfterReplay: this._replayBeforeCheck, recovering: this.recovering,
      showCheckHelp: this._showCheckHelp,
      showShapeHelp: this._showShapeHelp,
    });
  }

  // Steps are short (20-30 s), so a speed the user picked stays on the next step instead of
  // going back to 1x; while it holds, automatic slowdowns stay off (the user's choice wins).
  _resetPlayback() {
    this.loops = 0;
    const rate = this._userRate ?? 1;
    if (this._rate !== rate || this.slowed) {
      this.player.setRate(rate);
      this.emit("rate", rate);
    }
    this.slowed = false;
    this._manualRate = this._userRate !== null;
    this._rate = rate;
  }

  _moveTo(i, { recovering = false } = {}) {
    if (!this.tutorial?.steps.length) return;
    this._cancelNotice();
    if (i !== this.cur) this._resetPlayback();
    else this.loops = 0;
    this._watched = false;
    this.cur = Math.max(0, Math.min(i, this.tutorial.steps.length - 1));
    this.recovering = recovering;
    this._replayBeforeCheck = recovering && this.opts.auto;
    this._trickySlow();
    this.resetChecks();
    this.player.seek(this.step.start);
    if (this.running) this.player.play();
    this.emit("step", { index: this.cur, step: this.step });
    if (this.running) this._showPlaybackStatus();
    this._controls();
  }

  // User navigation is review, never evidence that a physical fold is complete.
  // Choosing a step card keeps the auto guide on (12/12): the step loops and checks as usual.
  selectStep(i) {
    this.reviewLocked = false;
    this.finished = false;
    this._lastAdvance = null;
    this._moveTo(i);
  }

  goTo(i) {
    this.reviewLocked = this.started && this.opts.auto;
    this.finished = false;
    this._lastAdvance = null;
    this._moveTo(i);
  }

  next() {
    if (!this.step) return;
    this.emit("skip", { index: this.step.index, auto: this.opts.auto, completionPending: this._noticeTimer !== null });
    this.reviewLocked = false;
    this._lastAdvance = null;
    if (this.cur >= this.tutorial.steps.length - 1) return this._finish("Finished · Last step skipped");
    this._moveTo(this.cur + 1);
  }

  _advance() {
    const advance = { index: this.cur, rate: this.player.rateValue?.() ?? this._rate };
    this._lastAdvance = advance;
    this.emit("auto", { type: "auto_advance", step: this.step?.index });
    // "I'm not done yet" is offered for a short while after moving on, then it goes away.
    if (this.opts.undoSec > 0)
      setTimeout(() => {
        if (this._lastAdvance !== advance) return;
        this._lastAdvance = null;
        this._controls();
      }, this.opts.undoSec * 1000);
    this.reviewLocked = false;
    if (this.cur >= this.tutorial.steps.length - 1) return this._finish("Guide finished");
    this._moveTo(this.cur + 1);
  }

  finishSession() {
    this._lastAdvance = null;
    this.reviewLocked = false;
    this._finish("Session finished");
  }

  _finish(text) {
    this.recovering = false;
    this.pause(text);
    this.finished = true;
    this.emit("status", { state: "done", text });
    this._controls();
  }

  back() { this.goTo(this.cur - 1); }
  replay() { this.goTo(this.cur); }

  stay() {
    if (!this._noticeTimer) return;
    this.recovering = true;
    this.emit("stay", { index: this.step.index });
    this._cancelNotice();
    this.reviewLocked = true;
    this.resetChecks();
    this.player.seek(this.step.start);
    if (this.running) this.player.play();
    this._showPlaybackStatus();
    this._controls();
  }

  pauseGuide() {
    if (!this.running || !this.opts.auto || this.reviewLocked) return;
    this.reviewLocked = true;
    this._cancelNotice();
    this.resetChecks();
    this._showPlaybackStatus();
    this._controls();
  }

  resumeGuide() {
    if (!this.opts.auto || !this.camera.on) return;
    this.reviewLocked = false;
    this.resetChecks();
    if (!this.running) this.start();
    else { this._showPlaybackStatus(); this._controls(); }
  }

  undoAdvance() {
    const previous = this._lastAdvance;
    if (!previous) return;
    this._lastAdvance = null;
    this.finished = false;
    this.reviewLocked = false;
    this.emit("revoke", { index: this.tutorial.steps[previous.index].index });
    this._moveTo(previous.index, { recovering: true });
    this._rate = previous.rate;
    this.player.setRate(previous.rate);
    this._manualRate = true;
    this.emit("rate", previous.rate);
    if (!this.running) this.start();
    this._controls();
  }

  setRate(rate) {
    this._manualRate = true;
    this._userRate = rate;
    this._rate = rate;
    this.player.setRate(rate);
    this.emit("rate", rate);
  }

  // Re-watch one action of the current step (tapped in the action list). Unlike seek() this keeps
  // the auto guide on: the user is still working on this step, only rewinding to the part they missed.
  replayAction(time) {
    const step = this.step;
    if (!step) return;
    const t = Math.min(Math.max(time, step.start), step.end - 0.5);
    this._cancelNotice();
    this.resetChecks();
    this.player.seek(t);
    if (this.running) this.player.play();
    this._showPlaybackStatus();
  }

  seek(time) {
    this._cancelNotice();
    this.resetChecks();
    this.reviewLocked = this.opts.auto && this.started;
    this._lastAdvance = null;
    const steps = this.tutorial?.steps || [];
    const i = steps.findLastIndex(step => time >= step.start);
    this.cur = Math.max(0, i);
    this.recovering = false;
    this._replayBeforeCheck = false;
    this.loops = 0;
    this.player.seek(time);
    this.emit("step", { index: this.cur, step: this.step });
    this._showPlaybackStatus();
    this._controls();
  }

  resetChecks() {
    this.hits = 0;
    this._uncertainCount = 0;
    this._showCheckHelp = false;
    this._showShapeHelp = false;
    this._lastPhase = null;
    this._checkGeneration++;
    this._checkedFrameTime = null;
    this._retryAt = 0;
    this.workMotion.reset();
    this._workState = "idle";
    this._showWorkStatus();
  }

  setAuto(enabled) {
    this._cancelNotice();
    this.opts.auto = enabled;
    this.recovering = false;
    this.reviewLocked = false;
    this._replayBeforeCheck = false;
    this.resetChecks();
    this.loops = 0;
    if (enabled && this.step) this.player.seek(this.step.start);
    if (this.running && enabled && !this.camera.on) {
      this.pause("Connect a camera, then choose Resume.");
    } else {
      this._showPlaybackStatus();
      this._controls();
    }
  }

  _showPlaybackStatus() {
    if (!this.step) return;
    // Step number, speed, the tricky tag and review state already show on screen,
    // so the status line stays empty while nothing is being checked.
    this.emit("status", { state: this.running ? "running" : "idle", text: "" });
  }

  // Where "has watched this step" starts: just after the step's last action, or near its end.
  _watchPoint(step) {
    const acts = (step.actions || []).map((a) => a.t).filter((t) => t >= step.start && t < step.end);
    return acts.length ? Math.min(Math.max(...acts) + 1, step.end - 0.25) : step.end - 0.25;
  }

  _enforceLoop() {
    if (!this.running || !this.opts.auto || !this.step) return;
    if (!this._watched && this.player.time() >= this._watchPoint(this.step)) {
      this._watched = true;
      // A fast folder may already be done and holding still: check a fresh photo now.
      if (this._lastPhase === "completed") { this._checkedFrameTime = null; this._retryAt = 0; }
    }
    if (this.player.time() >= this.step.end) {
      this._watched = true;
      this.emit("segment-end", { step: this.step });
      if (this._noticeTimer) {
        this.player.seek(this.step.end);
        this._holdingForNotice = true;
        this.player.pause();
      } else {
        this.player.seek(this.step.start);
        if (this._replayBeforeCheck && !this.reviewLocked) {
          this._replayBeforeCheck = false;
          this.resetChecks();
        }
        this._countLoop();
        if (!this.reviewLocked && this._uncertainCount >= UNCERTAIN_HELP_COUNT) {
          this._showCheckHelp = true;
        }
        // Stuck: the step has repeated and the last check still saw it mid-fold (pilot 12/12: the
        // completed fold helps someone who cannot get the shape, not someone the camera cannot see).
        if (!this.reviewLocked && this.loops >= UNCERTAIN_HELP_COUNT && this._lastPhase === "in_progress") {
          this._showShapeHelp = true;
        }
        this._controls();
      }
    }
  }

  // A step marked tricky by the analysis starts slower instead of waiting for slowAfter loops.
  // Only with auto guide on, and never over a speed the user picked.
  _trickySlow() {
    const { trickySlow, slowRate } = this.opts;
    if (!trickySlow || !this.opts.auto || !this.step?.tricky || this.slowed || this._manualRate || slowRate >= 1) return false;
    if (this.player.rates && !this.player.rates().includes(slowRate)) return false;
    this.slowed = true;
    this._rate = slowRate;
    this.player.setRate(slowRate);
    this.emit("rate", slowRate);
    this.emit("auto", { type: "tricky_slowdown", step: this.step?.index });
    return true;
  }

  // An unfinished step looped once more; slow down after opts.slowAfter loops.
  _countLoop() {
    if (!this.opts.auto || this.reviewLocked || this._noticeTimer) return;
    this.loops++;
    this.emit("auto", { type: "auto_loop", step: this.step?.index, detail: `loop ${this.loops}` });
    const { slowAfter, slowRate } = this.opts;
    if (!this.slowed && !this._manualRate && slowAfter > 0 && this.loops >= slowAfter && slowRate < 1 && (!this.player.rates || this.player.rates().includes(slowRate))) {
      this.slowed = true;
      this._rate = slowRate;
      this.player.setRate(slowRate);
      this.emit("rate", slowRate);
      this.emit("status", { state: "running", text: `Playing slower · ${slowRate}×`, onVideo: true });
      this.emit("auto", { type: "auto_slowdown", step: this.step?.index, detail: `${slowRate}x` });
    }
  }

  _cancelNotice() {
    clearTimeout(this._noticeTimer);
    this._noticeTimer = null;
    if (this._holdingForNotice && this.running) this.player.play();
    this._holdingForNotice = false;
  }

  // Completed: tell the user, then move on after opts.noticeSec.
  _complete() {
    const done = this.step.index;
    const last = this.cur >= this.tutorial.steps.length - 1;
    this.emit("complete", { index: done, last });
    if (!this.opts.noticeSec) return this._advance();
    this.emit("auto", { type: "move_on_notice", step: done });
    this.emit("status", { state: "running", text: last ? "Final step complete · Finishing" : `Step ${done} complete · Moving to step ${done + 1}`, onVideo: true });
    this._noticeTimer = setTimeout(() => {
      this._noticeTimer = null;
      if (this.running && this.opts.auto && !this.reviewLocked) this._advance();
    }, this.opts.noticeSec * 1000);
    this._controls();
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
    if (this.running && this.opts.auto && !this.camera.on) {
      this.pause("Camera disconnected · Reconnect, then choose Resume.");
      return;
    }
    if (!this.running || !this.opts.auto || this.reviewLocked || !this.step) {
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
    if (!this.running || !this.opts.auto || this.reviewLocked || this._replayBeforeCheck || !this.camera.on || this._workState !== "paused" || this.busy || this._noticeTimer) return;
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
    let settle;
    const request = {
      image,
      stepIndex: step.index,
      stepTitle: step.title,
      requestedAt: new Date().toISOString(),
      status: "pending",
      settled: new Promise((resolve) => { settle = resolve; }),
    };
    const sentAt = performance.now();
    this.emit("check-request", request);
    try {
      let result = await api.check(tutorialId, step.index, image, { mirrorOk: this.opts.mirrorOk });
      request.result = result;
      request.status = "discarded";
      if (!this.running || !this.opts.auto || this.reviewLocked || generation !== this._checkGeneration || step !== this.step
          || !this.camera.on) return;
      request.status = "applied";
      let confirmed =
        result.completed && result.phase === "completed" && result.matched_step_index === step.index;
      if (confirmed && this.opts.watchFirst && !this._watched) {
        // Too early: the user has not seen this step's folds yet. Keep the AI's "completed" (someone may
        // simply fold fast) but do not move on; a fresh photo is taken once the video reaches the last action.
        confirmed = false;
        request.status = "too_early";
      }
      this.hits = confirmed ? this.hits + 1 : 0;
      this._lastPhase = result.phase;
      if (request.status === "too_early") {
        this.emit("check", { result, hits: this.hits, step });
        return;
      }
      // Still folding says nothing about whether the paper is visible: leave the help count alone.
      if (result.phase === "uncertain") this._uncertainCount++;
      else if (result.phase !== "in_progress") {
        this._uncertainCount = 0;
        if (this._showCheckHelp) {
          this._showCheckHelp = false;
          this._controls();
        }
      }
      this.emit("check", { result, hits: this.hits, step });
      if (this.hits >= this.opts.need) {
        this._complete();
        return;
      }
      let text = result.reason || "Waiting for a clear match";
      if (result.phase === "uncertain") {
        // Routine uncertainty stays quiet. Offer help at a replay boundary instead.
        text = "";
        if (result.matched_step_index === step.index && this._workState === "paused" && this._checkedFrameTime !== null) {
          this._retryAt = performance.now() + UNCERTAIN_RETRY_MS;
        }
      }
      if (result.phase === "in_progress") text = "";  // still folding: stay quiet, the step keeps looping
      if (result.phase === "wrong") text = "Fold not confirmed · Replaying this step";
      if (confirmed) text = `Step ${step.index} · Complete`;
      if (confirmed) text += ` (${this.hits}/${this.opts.need})`;
      this.emit("status", { state: "running", text, onVideo: result.phase === "wrong" });
    } catch (e) {
      request.status = "error";
      request.error = e.message;
      if (this.running && generation === this._checkGeneration) {
        this.hits = 0;
        this.pause("Check unavailable · Choose Resume to retry, or turn off Auto guide in Settings.");
        this.emit("status", { state: "error", text: "Check unavailable · Choose Resume to retry, or turn off Auto guide in Settings." });
      }
    } finally {
      request.respondedAt = new Date().toISOString();
      request.elapsedMs = Math.round(performance.now() - sentAt);
      this._pendingCheckGeneration = null;
      this._showWorkStatus();
      settle();
      this.emit("check-response", request);
    }
  }
}
