const { chromium } = require("playwright");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : {}),
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1584, height: 1000 },
    });
    let analysisRequests = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/analyze"))
        analysisRequests++;
    });
    await page.route("**/cdn.jsdelivr.net/**", (route) => route.abort());
    // Keep the actual backend and all saved images; only video playback is a stub.
    await page.route("**/www.youtube.com/iframe_api", (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: `window.YT={Player:class{constructor(id,o){this.t=0;window.__savedPlayer=this;setTimeout(()=>o.events.onReady(),0)}getCurrentTime(){return this.t}getDuration(){return 266}getPlayerState(){return 2}seekTo(t){this.t=t}playVideo(){}pauseVideo(){}setPlaybackRate(){}getAvailablePlaybackRates(){return [1]}isMuted(){return false}}};window.onYouTubeIframeAPIReady();`,
      }),
    );
    await page.goto(process.env.TEST_URL || "http://127.0.0.1:8017", {
      waitUntil: "domcontentloaded",
    });
    await page.locator("#start:not([disabled])").waitFor();
    assert.equal(await page.locator(".step-button").count(), 8);
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".step-thumb img")].every(
        (img) => img.complete && img.naturalWidth > 0,
      ),
    );
    assert.equal(await page.locator(".step-thumb img:not(.icon)").count(), 8);
    await page.waitForFunction(() =>
      [...document.querySelectorAll("img.icon")].every(
        (img) => img.complete && img.naturalWidth > 0,
      ),
    );
    assert.equal(await page.locator("svg").count(), 0);
    await page.locator(".step-button").nth(2).click();
    assert.match(
      await page.locator("#currentTitle").textContent(),
      /Fold bottom corner up to form the lower diagonal flap/,
    );
    assert.equal(await page.evaluate(() => window.__savedPlayer.t), 72.5);
    assert.equal(
      await page
        .locator("#currentReference img")
        .evaluate((img) => img.complete && img.naturalWidth > 0),
      true,
    );
    assert.equal(
      analysisRequests,
      0,
      "restore must not trigger new model analysis",
    );
    await page.screenshot({
      path: "/tmp/followsync-ui-screenshots/restored-example.png",
      fullPage: true,
    });
    console.log(
      "PASS: real bundled 8-step example auto-restores, 8 thumbnails load, selection seeks correct segment, all PNG icons load, no SVG remains, no Analyze POST.",
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
