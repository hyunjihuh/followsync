// YouTube IFrame API wrapper: play a video and jump to any second from code.

let apiReady = new Promise((resolve) => {
  if (window.YT && window.YT.Player) return resolve();
  window.onYouTubeIframeAPIReady = resolve;
  const s = document.createElement("script");
  s.src = "https://www.youtube.com/iframe_api";
  document.head.appendChild(s);
});

export class Player {
  constructor(elementId) {
    this.elementId = elementId;
    this.yt = null;
  }

  async load(videoId) {
    await Promise.race([
      apiReady,
      new Promise((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                "YouTube could not load. Check your connection and try again.",
              ),
            ),
          15000,
        ),
      ),
    ]);
    if (this.yt) {
      this.yt.loadVideoById(videoId);
      return;
    }
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () =>
          reject(
            new Error(
              "The video did not respond. Try another link or allow YouTube in your browser.",
            ),
          ),
        15000,
      );
      this.yt = new YT.Player(this.elementId, {
        videoId,
        playerVars: { rel: 0, modestbranding: 1, playsinline: 1, controls: 0, fs: 0 },
        events: {
          onReady: () => {
            clearTimeout(timeout);
            resolve();
          },
          onError: (event) => {
            clearTimeout(timeout);
            reject(
              new Error(
                "YouTube could not play this video (code " + event.data + ").",
              ),
            );
          },
        },
      });
    });
  }

  get ready() {
    return !!(this.yt && this.yt.getCurrentTime);
  }
  time() {
    return this.ready ? this.yt.getCurrentTime() : 0;
  }
  seek(sec) {
    this.ready && this.yt.seekTo(sec, true);
  }
  play() {
    this.ready && this.yt.playVideo();
  }
  pause() {
    this.ready && this.yt.pauseVideo();
  }
  duration() {
    return this.ready ? this.yt.getDuration() : 0;
  }
  isPlaying() {
    return this.ready && this.yt.getPlayerState() === 1;
  }
  isMuted() {
    return this.ready && this.yt.isMuted();
  }
  toggleMute() {
    if (this.ready) this.isMuted() ? this.yt.unMute() : this.yt.mute();
  }
  rates() {
    // Right after a new video is loaded YouTube can return no list yet; use the usual set until it does.
    const rates = this.ready ? this.yt.getAvailablePlaybackRates?.() : null;
    return rates?.length ? rates : [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  }
  rateValue() {
    return this.ready && this.yt.getPlaybackRate ? this.yt.getPlaybackRate() : 1;
  }
  setRate(r) {
    this.ready && this.yt.setPlaybackRate(r);
  }
}
