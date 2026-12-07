// Camera input from any browser-visible video device, including Continuity Camera.

export class Camera {
  constructor(videoEl) {
    this.video = videoEl;
    this.stream = null;
    this.canvas = document.createElement('canvas');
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
  }

  get on() {
    return this.stream?.getVideoTracks().some(track => track.readyState === 'live' && !track.muted) ?? false;
  }

  /** Current frame as a JPEG data URL. Smaller width = faster check. */
  capture(width = 512, quality = 0.7) {
    const v = this.video;
    if (!this.on || v.readyState < 2 || !v.videoWidth) return null;
    const k = Math.min(1, width / v.videoWidth);
    this.canvas.width = Math.round(v.videoWidth * k);
    this.canvas.height = Math.round(v.videoHeight * k);
    this.canvas.getContext('2d').drawImage(v, 0, 0, this.canvas.width, this.canvas.height);
    return this.canvas.toDataURL('image/jpeg', quality);
  }
}
