// Playback sync: loop the current step until it is confirmed done, then move on.
// Owner: 단계 연동. UI only listens to the events below.
//
// Events (sync.on(name, fn)):
//   step    {index, step}            current step changed
//   check   {result, hits, step}     a check came back
//   explanation {result, reason}    a check's explanation finished
//   status  {state, text}            'idle' | 'running' | 'checking' | 'done' | 'error'
//   motion  state                   work-area activity for the camera panel

import { api } from './api.js';
import { WorkMotion } from './work-motion.js';

const MOTION_INTERVAL_MS = 125;

export class Sync {
  constructor(player, camera, opts = {}) {
    this.player = player;
    this.camera = camera;
    this.workMotion = new WorkMotion(camera);
    this.opts = { need: 1, auto: true, ...opts };
    this.tutorial = null;
    this.cur = 0;          // 0-based index into tutorial.steps
    this.hits = 0;         // consecutive "completed" answers
    this.running = false;
    this.busy = false;
    this.handlers = {};
    this._loopTimer = null;
    this._motionTimer = null;
    this._checkGeneration = 0;
    this._workState = 'idle';
    this._checkedPause = false;
  }

  on(name, fn) { (this.handlers[name] ||= []).push(fn); return this; }
  emit(name, data) { (this.handlers[name] || []).forEach(fn => fn(data)); }

  get step() { return this.tutorial?.steps[this.cur]; }

  setTutorial(t) {
    this.stop();
    this.tutorial = t;
    this.cur = 0;
    this.emit('step', { index: this.cur, step: this.step });
  }

  start() {
    if (this.running || !this.step) return;
    this.running = true;
    this.goTo(this.cur);
    this.player.play();
    // keep playback inside the current segment
    this._loopTimer = setInterval(() => this._enforceLoop(), 250);
    this._motionTimer = setInterval(() => this._trackWork(), MOTION_INTERVAL_MS);
  }

  stop() {
    this.running = false;
    this.resetChecks();
    clearInterval(this._loopTimer);
    clearInterval(this._motionTimer);
    this.player.pause();
    this.emit('status', { state: 'idle', text: 'Stopped' });
  }

  goTo(i) {
    if (!this.tutorial?.steps.length) return;
    this.cur = Math.max(0, Math.min(i, this.tutorial.steps.length - 1));
    this.resetChecks();
    this.player.seek(this.step.start);
    this.emit('step', { index: this.cur, step: this.step });
    if (this.running) this._showPlaybackStatus();
  }

  next() {
    if (this.cur >= this.tutorial.steps.length - 1) {
      this.stop();
      this.emit('status', { state: 'done', text: 'All steps done' });
      return;
    }
    this.goTo(this.cur + 1);
  }

  back() { this.goTo(this.cur - 1); }
  replay() { this.goTo(this.cur); }

  resetChecks() {
    this.hits = 0;
    this._checkGeneration++;
    this._checkedPause = false;
    this.workMotion.reset();
    this._setWorkState('idle');
  }

  setAuto(enabled) {
    this.opts.auto = enabled;
    this.resetChecks();
    if (this.running) this._showPlaybackStatus();
  }

  _showPlaybackStatus() {
    const text = this.opts.auto ? 'Following step' : 'Manual playback · Step';
    this.emit('status', { state: 'running', text: `${text} ${this.step.index}` });
  }

  _enforceLoop() {
    if (!this.running || !this.step) return;
    if (this.player.time() >= this.step.end) this.player.seek(this.step.start);
  }

  _setWorkState(state) {
    if (state === this._workState) return;
    this._workState = state;
    this.emit('motion', state);
  }

  _trackWork() {
    if (!this.running || !this.opts.auto || !this.step || !this.camera.on || this.camera.calibrating) {
      if (this._workState !== 'idle') {
        this.resetChecks();
        if (this.running) this._showPlaybackStatus();
      }
      return;
    }

    const state = this.workMotion.sample();
    if (this._workState === 'paused' && state !== 'paused') {
      this._checkGeneration++;
      this._checkedPause = false;
      this._showPlaybackStatus();
    }
    this._setWorkState(state);
    if (state === 'paused') void this._check();
  }

  async _check() {
    if (this.busy || this._checkedPause) return;
    const image = this.camera.capture();
    if (!image) return;
    this.busy = true;
    this._checkedPause = true;
    const tutorialId = this.tutorial.id;
    const step = this.step;
    const generation = this._checkGeneration;
    this.emit('status', { state: 'checking', text: 'Checking your paper…' });
    try {
      const result = await api.check(tutorialId, step.index, image);
      if (generation !== this._checkGeneration) return;
      // A fresh frame may show motion before the next scheduled tracking sample.
      this._trackWork();
      if (generation !== this._checkGeneration || this._workState !== 'paused') return;
      const confirmed = result.completed
        && result.phase === 'completed'
        && result.matched_step_index === step.index;
      this.hits = confirmed ? this.hits + 1 : 0;
      this.emit('check', { result, hits: this.hits, step });
      if (result.explanation_pending) {
        api.explainCheck(tutorialId, step.index, image, result.phase).then(
          detail => this.emit('explanation', { result, reason: detail.failure_reason }),
          () => this.emit('explanation', { result, reason: null }),
        );
      }
      if (this.hits >= this.opts.need) {
        this.next();
        return;
      }
      let text = result.reason || 'Waiting for a clear match';
      if (result.phase === 'folding') text = `Step ${result.matched_step_index} · Folding`;
      if (result.phase === 'completed') text = `Step ${result.matched_step_index} · Complete`;
      if (confirmed) text += ` (${this.hits}/${this.opts.need})`;
      this.emit('status', { state: 'running', text });
    } catch (e) {
      if (generation === this._checkGeneration) {
        this.hits = 0;
        this.emit('status', { state: 'error', text: e.message });
      }
    } finally {
      this.busy = false;
    }
  }
}
