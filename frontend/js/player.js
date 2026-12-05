// YouTube IFrame API wrapper: play a video and jump to any second from code.

let apiReady = new Promise(resolve => {
  if (window.YT && window.YT.Player) return resolve();
  window.onYouTubeIframeAPIReady = resolve;
  const s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(s);
});

export class Player {
  constructor(elementId) {
    this.elementId = elementId;
    this.yt = null;
  }

  async load(videoId) {
    await apiReady;
    if (this.yt) {
      this.yt.loadVideoById(videoId);
      return;
    }
    await new Promise(resolve => {
      this.yt = new YT.Player(this.elementId, {
        videoId,
        playerVars: { rel: 0, modestbranding: 1, playsinline: 1 },
        events: { onReady: resolve },
      });
    });
  }

  get ready() { return !!(this.yt && this.yt.getCurrentTime); }
  time() { return this.ready ? this.yt.getCurrentTime() : 0; }
  seek(sec) { this.ready && this.yt.seekTo(sec, true); }
  play() { this.ready && this.yt.playVideo(); }
  pause() { this.ready && this.yt.pauseVideo(); }
  setRate(r) { this.ready && this.yt.setPlaybackRate(r); }
}
