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
    this.canvas = document.createElement('canvas');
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
    if (this.phonePreview && !this.phonePreview.hidden) {
      this.phonePreview.hidden = true;
      this.phonePreview.width = 0;
      this.lastPhoneFrame = 0;
    }
  }

  showPhoneFrame(frame) {
    const preview = this.phonePreview;
    if (preview.hidden) this.stop();
    if (preview.width !== frame.width || preview.height !== frame.height) {
      preview.width = frame.width;
      preview.height = frame.height;
    }
    preview.getContext('2d').drawImage(frame, 0, 0);
    this.lastPhoneFrame = performance.now();
    this.video.hidden = true;
    preview.hidden = false;
  }

  get on() {
    return !!this.stream || (this.lastPhoneFrame > 0 && performance.now() - this.lastPhoneFrame < 1500);
  }

  /** Current frame as a JPEG data URL. Smaller width = faster check. */
  capture(width = 512, quality = 0.7) {
    return this.drawFrame(width)?.toDataURL('image/jpeg', quality) ?? null;
  }

  async captureBlob(width = 720, quality = 0.65) {
    const frame = this.drawFrame(width);
    if (!frame) return null;
    return new Promise(resolve => frame.toBlob(resolve, 'image/jpeg', quality));
  }

  drawFrame(maxWidth) {
    if (!this.on) return null;
    const source = this.video.hidden ? this.phonePreview : this.video;
    if (source === this.video && this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null;
    const width = source.videoWidth ?? source.width;
    const height = source.videoHeight ?? source.height;
    if (!width || !height) return null;
    const scale = Math.min(1, maxWidth / width);
    this.canvas.width = Math.round(width * scale);
    this.canvas.height = Math.round(height * scale);
    this.canvas.getContext('2d').drawImage(source, 0, 0, this.canvas.width, this.canvas.height);
    return this.canvas;
  }
}
