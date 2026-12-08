// Deterministic UI integration check: stubs YouTube / AI, never claims live model accuracy.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
(async () => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : {}),
  });
  const page = await browser.newPage({
    viewport: { width: 1584, height: 1000 },
  });
  page.setDefaultTimeout(8000);
  await page.route("**/cdn.jsdelivr.net/**", (route) => route.abort());
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const base = process.env.TEST_URL || "http://127.0.0.1:8017";
  const titles = [
    "Prepare",
    "Fold in half",
    "Fold corners",
    "Turn over",
    "Shape legs",
    "Fold base",
    "Finish",
  ];
  const tutorial = {
    id: "ui-fixture",
    source: { video_id: "b29eyGD81LQ", title: "Jumping frog", duration: 204 },
    created_by: "pipeline",
    steps: titles.map((title, i) => ({
      index: i + 1,
      title,
      goal: "Bring both corners to the center crease.",
      start: i * 29,
      end: (i + 1) * 29,
      ref_frames: [],
    })),
  };
  await page.route("**/www.youtube.com/iframe_api", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: `window.YT={Player:class{constructor(id,options){this.t=0;this.state=2;this.muted=false;window.__testPlayer=this;setTimeout(()=>options.events.onReady(),5)}loadVideoById(){this.t=0}getCurrentTime(){return this.t}getDuration(){return 204}getPlayerState(){return this.state}seekTo(t){this.t=t}playVideo(){this.state=1}pauseVideo(){this.state=2}setPlaybackRate(r){this.rate=r}getAvailablePlaybackRates(){return [.5,.75,1,1.25,1.5,2]}isMuted(){return this.muted}mute(){this.muted=true}unMute(){this.muted=false}}};window.onYouTubeIframeAPIReady();`,
    }),
  );
  await page.route("**/api/health", (route) =>
    route.fulfill({ json: { mock: true } }),
  );
  await page.route("**/api/analyze", (route) =>
    route.fulfill({ json: tutorial }),
  );
  await page.route("**/api/tutorials/*", (route) =>
    route.fulfill({ status: 404, json: { detail: "No cached fixture" } }),
  );
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.getByText("Demo mode", { exact: true }).waitFor();
  assert.equal(await page.locator("#start").isDisabled(), true);
  assert.equal(
    (await page.locator("#currentGoal").textContent()).trim(),
    "Analyze a tutorial to see the next instruction.",
  );
  await page.locator("#analyze").click();
  await page.locator("#start:not([disabled])").waitFor();
  assert.equal(await page.locator(".step-button").count(), 7);
  await page
    .getByRole("button", { name: "Step 3: Fold corners", exact: true })
    .click();
  assert.match(
    await page.locator("#currentTitle").textContent(),
    /03.*Fold corners/,
  );
  assert.equal(
    await page.locator(".step-check").count(),
    0,
    "manual skip must not claim completion",
  );
  assert.equal(
    await page.locator('.step-button[aria-current="step"]').count(),
    1,
  );
  assert.equal(
    await page.locator("#overlayNumber").textContent(),
    "Step 03 / 07",
  );
  await page.locator("#start").click();
  await page.waitForTimeout(300);
  assert.equal(
    await page.locator(".step-check").count(),
    0,
    "starting playback does not check a segment",
  );
  // Checkpoint mode: reaching the segment end alone never marks a step as done.
  await page.evaluate(() => {
    window.__testPlayer.t = 87;
  });
  await page.waitForTimeout(400);
  assert.equal(
    await page.locator('.step-progress[data-check-state="played"]').count(),
    0,
    "playback alone does not mark a step",
  );
  assert.equal(
    await page.locator('.step-progress[data-check-state="confirmed"]').count(),
    0,
  );
  assert.equal(
    await page.locator(".step-check").count(),
    0,
    "reaching or seeking to the segment end does not check the segment",
  );
  assert.equal(
    await page.locator("#checkDisplayLabel").textContent(),
    "Checkpoint checks",
  );
  await page.locator("#holdMode").click();
  await page.evaluate(() => {
    window.__testPlayer.t = 89;
  });
  await page.waitForTimeout(350);
  assert.equal(await page.evaluate(() => window.__testPlayer.t), 87);
  assert.equal(await page.evaluate(() => window.__testPlayer.state), 2);
  await page.locator("#loopMode").click();
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__testPlayer.t), 58);
  assert.equal(await page.evaluate(() => window.__testPlayer.state), 1);
  await page
    .locator("#rate")
    .selectOption("0.75")
    .catch(() => page.locator("#rate").selectOption("0.75"));
  assert.equal(await page.evaluate(() => window.__testPlayer.rate), 0.75);
  await page.locator("#mute").click();
  assert.equal(await page.evaluate(() => window.__testPlayer.muted), true);
  await page.locator("#start").click();
  await page.locator("#settings").click();
  assert.equal(
    await page.locator("#settingsDialog").evaluate((el) => el.open),
    true,
  );
  await page.locator("#mirrorCamera").uncheck();
  assert.equal(
    await page
      .locator("#cam")
      .evaluate((el) => el.classList.contains("unmirrored")),
    true,
  );
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator("#timelineToggle").click();
  assert.equal(await page.locator("#timelineBody").isHidden(), true);
  await page.locator("#timelineToggle").click();
  // Camera-denial feedback is visible; no camera permission or real feed is needed.
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new Error("Permission denied (test)");
    };
  });
  await page.locator("#camOn").click();
  await page.waitForFunction(() =>
    document
      .getElementById("statusText")
      .textContent.includes("Permission denied"),
  );
  assert.equal(await page.locator("#cameraEmpty").isVisible(), true);
  const out = process.env.SCREENSHOT_DIR || "/tmp/followsync-ui-screenshots";
  fs.mkdirSync(out, { recursive: true });
  await page.screenshot({
    path: path.join(out, "desktop.png"),
    fullPage: true,
  });
  for (const width of [1280, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(200);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      `no page overflow at ${width}`,
    );
    const rects = await page.evaluate(() => {
      const a = document.querySelector(".brand").getBoundingClientRect(),
        b = document.querySelector(".playback-mode").getBoundingClientRect(),
        c = document.querySelector(".header-actions").getBoundingClientRect();
      return {
        brand: { right: a.right, bottom: a.bottom },
        toggle: { left: b.left, right: b.right, top: b.top },
        actions: { left: c.left, bottom: c.bottom },
      };
    });
    assert.ok(
      rects.toggle.top >= Math.max(rects.brand.bottom, rects.actions.bottom) ||
        (rects.toggle.left >= rects.brand.right &&
          rects.toggle.right <= rects.actions.left),
      `header doesn't collide at ${width}`,
    );
    await page.screenshot({
      path: path.join(out, `width-${width}.png`),
      fullPage: true,
    });
  }
  assert.deepEqual(errors, []);
  // A failed analysis must restore controls and surface its error.
  await page.setViewportSize({ width: 1584, height: 1000 });
  await page.route("**/api/analyze", (route) =>
    route.fulfill({
      status: 502,
      json: { detail: "Analysis unavailable (test)" },
    }),
  );
  await page.locator("#analyze").click();
  await page.waitForFunction(() =>
    document
      .getElementById("statusText")
      .textContent.includes("Analysis unavailable"),
  );
  assert.equal(await page.locator("#start").isDisabled(), false);
  // Loading a tutorial clears transient playback checks; a selection while paused
  // must not count as playback or carry checks over to another tutorial.
  await page.route("**/api/analyze", (route) =>
    route.fulfill({ json: tutorial }),
  );
  await page.locator("#analyze").click();
  await page.locator("#start:not([disabled])").waitFor();
  assert.equal(await page.locator(".step-check").count(), 0);
  await page.locator('.step-button[data-i="5"]').click();
  await page.waitForTimeout(300);
  assert.equal(
    await page.locator(".step-check").count(),
    0,
    "paused selection never checks a segment",
  );
  console.log(
    "PASS: analysis, step navigation, loop / hold, replay on mode change, speed, mute, settings, camera error, failure recovery, responsive layout; no JS errors.",
  );
  await browser.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
