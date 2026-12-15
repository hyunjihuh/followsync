// Screen recording for user tests (12/15, 현지): the observer used to have to start a separate recorder,
// and the 12/15 test ended up with no video at all. Starting a study session now asks the browser to
// share a screen (pick "this tab"); the video goes into the session ZIP as screen-recording.webm.
// Declining or an unsupported browser never blocks the test.

const OPTIONS = {
  video: { frameRate: 15 },
  audio: true,
  preferCurrentTab: true,
  selfBrowserSurface: "include",
  surfaceSwitching: "exclude",
  systemAudio: "exclude",
};

function pickMime() {
  const types = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  return types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || "";
}

export class ScreenRecorder {
  // log(detail): writes a "screen_recording" event to the study timeline.
  constructor(log = () => {}, onState = () => {}) {
    this.log = log;
    this.onState = onState;
    this.startedAt = "";
    this.chunks = [];
    this.recorder = null;
    this.stream = null;
    this.done = null;
  }

  // Must be called straight from the click that starts the session (browsers need the user gesture).
  start() {
    const md = navigator.mediaDevices;
    if (!md?.getDisplayMedia || !window.MediaRecorder) {
      this.log("unsupported");
      return;
    }
    let request;
    try {
      request = md.getDisplayMedia(OPTIONS);
    } catch {
      this.log("unsupported");
      return;
    }
    this.done = request.then(
      (stream) => this.#record(stream),
      () => {
        this.log("declined");
        return null;
      },
    );
  }

  #record(stream) {
    if (this.stopping) {
      stream.getTracks().forEach((t) => t.stop());
      return null;
    }
    this.stream = stream;
    const mimeType = pickMime();
    this.recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    this.recorder.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    const stopped = new Promise((resolve) => (this.recorder.onstop = resolve));
    // The browser's own "Stop sharing" bar ends the video track: keep what was recorded so far.
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (this.stopping) return;
      this.stopping = true;
      this.log("stopped_by_user");
      this.#finish();
    });
    this.recorder.start(1000);
    this.startedAt = new Date().toISOString();
    this.log("started");
    this.onState(true);
    return stopped.then(() => (this.chunks.length ? new Blob(this.chunks, { type: this.recorder.mimeType || "video/webm" }) : null));
  }

  #finish() {
    if (this.recorder?.state === "recording") this.recorder.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.onState(false);
  }

  // Session end: log the stop now (so it lands in events.csv), then finish in the background.
  stop() {
    if (!this.stopping) {
      this.stopping = true;
      if (this.recorder) this.log("stopped");
      this.#finish();
    }
  }

  // Bytes of the recording for the ZIP, or null (declined, unsupported, nothing recorded).
  async bytes() {
    if (!this.done) return null;
    const blob = await this.done;
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  }
}
