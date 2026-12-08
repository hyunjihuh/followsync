// Camera input from any browser-visible video device (including Continuity Camera)
// or from a paired phone that streams JPEG frames over a WebSocket.

import { perspectiveTransform, warpPerspective } from './perspective.js';

export function openCameraSocket(role) {
  return new WebSocket(`wss://${location.host}/api/camera/${role}`);
}

export class Camera {
  constructor(videoEl, phonePreview = null) {
    this.video = videoEl;
    this.phonePreview = phonePreview;
    this.stream = null;
    this.request = 0;
    this.lastPhoneFrame = 0;
    this.source = 'webcam'; // 'webcam' | 'phone'
    this.canvas = document.createElement('canvas');
    this.sourceCanvas = document.createElement('canvas');
    this.sourceContext = this.sourceCanvas.getContext('2d', { willReadFrequently: true });
    this.calibration = null;
    this.calibrating = false;
  }

  static async list() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(d => d.kind === 'videoinput');
  }

  async start(deviceId, video = { width: 1280 }) {
    this.stop();
    const request = this.request;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: deviceId ? { ...video, deviceId: { exact: deviceId } } : video,
      audio: false,
    });
    if (request !== this.request) {
      stream.getTracks().forEach(track => track.stop());
      return null;
    }
    this.stream = stream;
    this.video.srcObject = stream;
    try {
      await this.video.play();
      return request === this.request ? stream : null;
    } catch (error) {
      if (request !== this.request) return null;
      this.stop();
      throw error;
    }
  }

  stop() {
    this.request++;
    this.stream?.getTracks().forEach(track => track.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.video.hidden = false;
    this.calibration = null;
    this.source = 'webcam';
    this.lastPhoneFrame = 0;
    if (this.phonePreview) {
      this.phonePreview.hidden = true;
      this.phonePreview.width = 0;
    }
  }

  /** Show a frame received from the paired phone; switches the source to the phone. */
  showPhoneFrame(frame) {
    const preview = this.phonePreview;
    if (!preview) return;
    if (this.source !== 'phone') {
      this.stop();
      this.source = 'phone';
    }
    if (preview.width !== frame.width || preview.height !== frame.height) {
      preview.width = frame.width;
      preview.height = frame.height;
    }
    preview.getContext('2d').drawImage(frame, 0, 0);
    this.lastPhoneFrame = performance.now();
    this.setLiveVisible(!this.calibrating);
  }

  get usingPhone() {
    return this.source === 'phone' && Boolean(this.phonePreview);
  }

  /** Show or hide whichever live view (webcam video or phone preview) is active. */
  setLiveVisible(visible) {
    this.video.hidden = this.usingPhone || !visible;
    if (this.phonePreview) this.phonePreview.hidden = !this.usingPhone || !visible;
  }

  get on() {
    if (this.usingPhone) return this.lastPhoneFrame > 0 && performance.now() - this.lastPhoneFrame < 1500;
    return this.stream?.getVideoTracks().some(track => track.readyState === 'live' && !track.muted) ?? false;
  }

  get deviceId() {
    return this.stream?.getVideoTracks()[0]?.getSettings().deviceId;
  }

  /** Active source element and its pixel size. */
  _source() {
    if (this.usingPhone) {
      const p = this.phonePreview;
      return { el: p, width: p.width, height: p.height };
    }
    const v = this.video;
    if (v.readyState < 2) return null;
    return { el: v, width: v.videoWidth, height: v.videoHeight };
  }

  get frameAspect() {
    const s = this.usingPhone
      ? { width: this.phonePreview.width, height: this.phonePreview.height }
      : { width: this.video.videoWidth, height: this.video.videoHeight };
    return s.height ? s.width / s.height : 0;
  }

  get hasCalibration() {
    return Boolean(this.calibration && Math.abs(this.frameAspect / this.calibration.frameAspect - 1) < 0.01);
  }

  setCalibration(calibration) {
    if (!calibration) {
      this.calibration = null;
      return;
    }
    const { corners, matAspect, frameAspect } = calibration;
    if (![matAspect, frameAspect].every(ratio => Number.isFinite(ratio) && ratio > 0)) {
      throw new Error('Enter a positive mat width and height.');
    }
    this.calibration = { ...calibration, transform: perspectiveTransform(corners) };
  }

  /** Draw the raw camera frame (webcam or phone) into `canvas`, scaled to at most `width`. */
  drawFrame(canvas, width) {
    if (!this.on) return false;
    const s = this._source();
    if (!s || !s.width || !s.height) return false;
    const k = Math.min(1, width / s.width);
    const frameWidth = Math.max(1, Math.round(s.width * k));
    const frameHeight = Math.max(1, Math.round(s.height * k));
    if (canvas.width !== frameWidth) canvas.width = frameWidth;
    if (canvas.height !== frameHeight) canvas.height = frameHeight;
    canvas.getContext('2d').drawImage(s.el, 0, 0, canvas.width, canvas.height);
    return true;
  }

  /** Draw the work area in mat coordinates when calibration is active. */
  drawWorkFrame(canvas, width) {
    if (this.calibrating) return false;
    if (!this.calibration) return this.drawFrame(canvas, width);
    if (!this.hasCalibration || !this.drawFrame(this.sourceCanvas, width * 2)) return false;

    const source = this.sourceContext.getImageData(0, 0, this.sourceCanvas.width, this.sourceCanvas.height);
    const { matAspect, transform } = this.calibration;
    const frameWidth = Math.max(1, Math.round(Math.min(width, width * matAspect)));
    const frameHeight = Math.max(1, Math.round(Math.min(width, width / matAspect)));
    if (canvas.width !== frameWidth) canvas.width = frameWidth;
    if (canvas.height !== frameHeight) canvas.height = frameHeight;
    const context = canvas.getContext('2d');
    const output = context.createImageData(canvas.width, canvas.height);
    warpPerspective(source, output, transform);
    context.putImageData(output, 0, 0);
    return true;
  }

  /** Current work frame as a JPEG data URL. Smaller width = faster check. */
  capture(width = 512, quality = 0.7) {
    return this.drawWorkFrame(this.canvas, width) ? this.canvas.toDataURL('image/jpeg', quality) : null;
  }

  /** Raw frame as a JPEG blob (used by the phone page to stream frames). */
  async captureBlob(width = 720, quality = 0.65) {
    if (!this.drawFrame(this.canvas, width)) return null;
    return new Promise(resolve => this.canvas.toBlob(resolve, 'image/jpeg', quality));
  }
}
