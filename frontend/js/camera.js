// Camera input from any browser-visible video device, including Continuity Camera.

import { perspectiveTransform, warpPerspective } from './perspective.js';

export class Camera {
  constructor(videoEl) {
    this.video = videoEl;
    this.stream = null;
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

  async start(deviceId) {
    this.stop();
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: deviceId ? { deviceId: { exact: deviceId }, width: 1280 } : { width: 1280 },
    });
    this.video.srcObject = this.stream;
    try {
      await this.video.play();
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  stop() {
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.calibration = null;
  }

  get on() {
    return this.stream?.getVideoTracks().some(track => track.readyState === 'live' && !track.muted) ?? false;
  }

  get deviceId() {
    return this.stream?.getVideoTracks()[0]?.getSettings().deviceId;
  }

  get frameAspect() {
    return this.video.videoHeight ? this.video.videoWidth / this.video.videoHeight : 0;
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

  drawFrame(canvas, width) {
    const v = this.video;
    if (!this.on || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return false;
    const k = Math.min(1, width / v.videoWidth);
    canvas.width = Math.round(v.videoWidth * k);
    canvas.height = Math.max(1, Math.round(v.videoHeight * k));
    canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
    return true;
  }

  /** Current JPEG frame in mat coordinates when calibration is active. */
  capture(width = 512, quality = 0.7) {
    if (this.calibrating) return null;
    if (!this.calibration) {
      return this.drawFrame(this.canvas, width) ? this.canvas.toDataURL('image/jpeg', quality) : null;
    }
    if (!this.hasCalibration || !this.drawFrame(this.sourceCanvas, width * 2)) return null;

    const source = this.sourceContext.getImageData(0, 0, this.sourceCanvas.width, this.sourceCanvas.height);
    const { matAspect, transform } = this.calibration;
    this.canvas.width = Math.max(1, Math.round(Math.min(width, width * matAspect)));
    this.canvas.height = Math.max(1, Math.round(Math.min(width, width / matAspect)));
    const context = this.canvas.getContext('2d');
    const output = context.createImageData(this.canvas.width, this.canvas.height);
    warpPerspective(source, output, transform);
    context.putImageData(output, 0, 0);
    return this.canvas.toDataURL('image/jpeg', quality);
  }
}
