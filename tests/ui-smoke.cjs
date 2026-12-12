// Deterministic UI integration check: stubs YouTube / AI, never claims live model accuracy.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");

function readStudyZip(bytes) {
  const entries = new Map();
  for (let offset = 0; bytes.readUInt32LE(offset) === 0x04034b50;) {
    const size = bytes.readUInt32LE(offset + 18);
    const filenameLength = bytes.readUInt16LE(offset + 26);
    const nameStart = offset + 30;
    const nameEnd = nameStart + filenameLength;
    const dataStart = nameEnd + bytes.readUInt16LE(offset + 28);
    entries.set(bytes.toString("utf8", nameStart, nameEnd), bytes.subarray(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return entries;
}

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
  const testPage = new URL(base);
  testPage.searchParams.set("dev", "");
  await page.goto(testPage.href, { waitUntil: "domcontentloaded" });
  await page.locator("#devDialog[open]").waitFor();
  await page.keyboard.press("Escape");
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
  // Manual playback does not require camera permission. Auto guide lives in Settings.
  assert.equal(await page.locator("#loopMode, #holdMode, #railSettings").count(), 0);
  await page.locator("#settings").click();
  await page.locator("#auto").uncheck();
  await page.locator("#participantId").fill("P-01");
  await page.getByRole("button", { name: "Close", exact: true }).click();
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
  assert.equal(await page.evaluate(() => window.__testPlayer.t), 87, "manual playback is not forced to loop");
  await page.locator("#playPause").click();
  assert.equal(await page.evaluate(() => window.__testPlayer.state), 2);
  await page.locator("#playPause").click();
  assert.equal(await page.evaluate(() => window.__testPlayer.t), 87, "resume preserves position");
  assert.equal(await page.evaluate(() => window.__testPlayer.state), 1);
  await page
    .locator("#rate")
    .selectOption("0.75")
    .catch(() => page.locator("#rate").selectOption("0.75"));
  assert.equal(await page.evaluate(() => window.__testPlayer.rate), 0.75);
  await page.locator("#mute").click();
  assert.equal(await page.evaluate(() => window.__testPlayer.muted), true);
  await page.locator("#playPause").click();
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

  const seek = await page.locator("#seek").boundingBox();
  await page.mouse.move(seek.x + seek.width * 0.3, seek.y + seek.height / 2);
  await page.mouse.down();
  await page.mouse.move(seek.x + seek.width * 0.65, seek.y + seek.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.locator("#back").click();
  await page.locator("#replay").click();
  await page.locator("#next").click();

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#finishSession").click(),
  ]);
  assert.match(download.suggestedFilename(), /^followsync-study-.*\.zip$/);
  const manualZip = fs.readFileSync(await download.path());
  const manualEntries = readStudyZip(manualZip);
  const savedCsv = manualEntries.get("session.csv").toString();
  const manualResults = manualEntries.get("step_results.csv").toString();
  assert.equal(manualResults.trim().split("\r\n").length, tutorial.steps.length + 1);
  assert.match(manualResults, /7,Finish,not_evaluated,/);
  assert.equal(savedCsv.charCodeAt(0), 0xfeff);
  const [header, values] = savedCsv.slice(1).trimEnd().split("\r\n");
  const csv = Object.fromEntries(header.split(",").map((field, i) => [field, values.split(",")[i]]));
  assert.equal(csv.participant_id, "P-01");
  assert.equal(csv.tutorial_title, tutorial.source.title);
  for (const field of ["started_at", "ended_at", "tutorial_id", "condition", "video_id"]) {
    assert.equal(Object.hasOwn(csv, field), false, `CSV omits ${field}`);
  }
  assert.equal(csv.end_reason, "observer_finished");
  assert.ok(Number(csv.elapsed_seconds) > 0);
  assert.equal(csv.pause_count, "2");
  assert.equal(csv.resume_count, "1");
  assert.equal(csv.previous_step_count, "1");
  assert.equal(csv.next_step_count, "1");
  assert.equal(csv.replay_step_count, "1");
  assert.equal(csv.seek_count, "1", "one drag counts as one seek");
  assert.equal(csv.select_step_count, "0", "choosing a step before start is excluded");
  assert.equal(csv.total_button_presses, "9");
  assert.equal(await page.locator("#finishSession").isHidden(), true);
  await page.locator("#settings").click();
  const [retryDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#downloadStudyReport").click(),
  ]);
  assert.deepEqual(fs.readFileSync(await retryDownload.path()), manualZip);
  await page.getByRole("button", { name: "Close", exact: true }).click();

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
    const collision = await page.evaluate(() => {
      const a = document.querySelector(".brand").getBoundingClientRect();
      const b = document.querySelector(".header-actions").getBoundingClientRect();
      return a.right > b.left && a.top < b.bottom && b.top < a.bottom;
    });
    assert.equal(collision, false, `header does not collide at ${width}`);
    await page.screenshot({
      path: path.join(out, `width-${width}.png`),
      fullPage: true,
    });
  }
  assert.deepEqual(errors, []);
  // A failed analysis must restore controls and surface its error.
  await page.setViewportSize({ width: 1584, height: 1000 });
  await page.locator("#changeVideo").click();
  await page.route("**/api/analyze", (route) =>
    route.fulfill({
      status: 502,
      json: { detail: "Analysis unavailable (test)" },
    }),
  );
  await page.locator("#analyze").click();
  await page.waitForFunction(() =>
    document
      .getElementById("analyzeNote")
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

  // Use real browser JPEG encoding but simulated camera activity and judge responses.
  const sentImage = await page.evaluate(async () => {
    const [{ Camera }, { WorkMotion }] = await Promise.all([
      import("/js/camera.js"),
      import("/js/work-motion.js"),
    ]);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    context.fillStyle = "green";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL("image/jpeg");
    Object.defineProperty(Camera.prototype, "on", { get: () => true });
    Object.defineProperty(Camera.prototype, "frameTime", { get: () => performance.now() });
    Camera.prototype.capture = () => image;
    WorkMotion.prototype.sample = () => "paused";
    return image;
  });
  const requests = [];
  let finishCheck;
  const heldCheck = new Promise((resolve) => { finishCheck = resolve; });
  await page.route("**/api/check?**", async (route) => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) {
      await route.fulfill({ status: 502, json: { detail: "Model unavailable (test)" } });
      return;
    }
    await heldCheck;
    await route.fulfill({ json: { completed: true, phase: "completed", matched_step_index: 6 } });
  });
  await page.locator("#settings").click();
  await page.locator("#auto").check();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator("#start").click();
  await page.locator("#log .log-result").filter({ hasText: "Request failed" }).waitFor();
  const retryRequest = page.waitForRequest((request) => request.url().includes("/api/check?"));
  await page.locator("#playPause").click();
  await retryRequest;
  await page.locator("#log .log-result").filter({ hasText: "Checking…" }).waitFor();
  const zipDownload = page.waitForEvent("download");
  await page.locator("#finishSession").click();
  finishCheck();
  const studyZip = await zipDownload;
  assert.match(studyZip.suggestedFilename(), /\.zip$/);
  await page.locator("#log .log-result").filter({ hasText: "Complete · Not applied" }).waitFor();
  const entries = readStudyZip(fs.readFileSync(await studyZip.path()));
  assert.deepEqual(Array.from(entries.keys()), ["session.csv", "checks.csv", "events.csv", "step_results.csv", "photos/check-0001.jpg", "photos/check-0002.jpg"]);
  assert.match(entries.get("step_results.csv").toString(), /6,Fold base,not_evaluated,/);
  assert.match(entries.get("session.csv").toString(), /total_button_presses/);
  const checks = entries.get("checks.csv").toString();
  assert.match(checks, /1,photos\/check-0001\.jpg,.*?,6,.*?,error,.*?Model unavailable \(test\)/);
  assert.match(checks, /2,photos\/check-0002\.jpg,.*?,6,.*?,discarded,completed,/);
  for (const [index, request] of requests.entries()) {
    assert.equal(request.image, sentImage);
    assert.deepEqual(entries.get(`photos/check-000${index + 1}.jpg`), Buffer.from(request.image.split(",")[1], "base64"));
  }
  await page.locator("#settings").click();
  assert.equal(await page.locator("#downloadStudyReport").textContent(), "Download last session ZIP");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  // Complete a step, return to it, and verify optional review controls below the video.
  await page.route("**/api/check?**", (route) => route.fulfill({
    json: { completed: true, phase: "completed", matched_step_index: 1 },
  }));
  await page.locator("#start").click();
  await page.locator('.step-button[data-i="1"][aria-current="step"]').waitFor();
  assert.equal(await page.locator("#guideTools.is-recovery").count(), 0);
  assert.equal(await page.locator("#pauseGuide").isVisible(), false);
  assert.equal(await page.locator("#resumeGuide").isVisible(), false);
  await page.locator("#undoAdvance").click();
  await page.locator('.step-button[data-i="0"][aria-current="step"]').waitFor();
  assert.equal(await page.locator("#guideState").textContent(), "Auto guide on");
  assert.equal(await page.locator("#resumeGuide").isVisible(), false);
  assert.match(await page.locator("#interactionHint").textContent(), /Replaying this step/);
  assert.equal(await page.locator("#guideTools.is-recovery").count(), 1);
  await page.locator("#pauseGuide").click();
  assert.equal(await page.locator("#guideState").textContent(), "Auto guide paused");
  assert.equal(await page.locator("#videoStage #resumeGuide").count(), 0);
  await page.locator("#resumeGuide").click();
  assert.equal(await page.locator("#guideState").textContent(), "Auto guide on");
  await page.locator('.step-button[data-i="2"]').click();
  assert.equal(await page.locator("#guideTools.is-recovery").count(), 0);
  assert.equal(await page.locator("#resumeGuide").isVisible(), true);

  assert.deepEqual(errors, []);
  console.log(
    "PASS: analysis, step navigation, manual playback, unified pause / resume, speed, mute, settings, camera error, study CSV, failure recovery, responsive layout; no JS errors.",
  );
  await browser.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
