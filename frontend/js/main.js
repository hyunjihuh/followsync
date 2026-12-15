// Existing API / camera / sync contracts are retained; this file wires the editor UI.
import { api } from "./api.js";
import { Player } from "./player.js?v=two-layer";
import { Camera } from "./camera.js";
import { bindPhonePairing } from "./phone-pairing.js";
import { Sync } from "./sync.js?v=1215c";
import { bindDevPanel } from "./dev-settings.js";
import { setHandMoveLimit } from "./work-motion.js";
import { StudySession, downloadStudyReport } from "./study-session.js?v=1215c";
import { ScreenRecorder } from "./screen-recorder.js?v=1215c";
import { StudyEvents } from "./study-events.js?v=two-layer";
import * as ui from "./ui.js?v=1215c";
const $ = (id) => document.getElementById(id);
const player = new Player("player");
const camera = new Camera($("cam"), $("phonePreview"));
// need: how many confirmed checks before moving on.
const sync = new Sync(player, camera, { need: 1 });
const study = new StudySession();
const studyEvents = new StudyEvents();
let lastStudyReport = null;
const trackAction = (action, run) => (value) => {
  study.record(action);
  if (study.active) studyEvents.manual(action, sync.step?.index ?? "");
  return run(value);
};
const endPhonePairing = bindPhonePairing(camera, (on) => {
  sync.resetChecks();
  if (!on && sync.running && sync.opts.auto) sync.pause("Camera disconnected · Reconnect, then choose Resume.");
  ui.setCamera(on);
});
let tutorial = null;
let analyzed = false;
let loadVersion = 0;
// Temporary interface preview. Yoono: switch to "checkpoint" when wiring the
// agreed checkpoint-completion event; keep real completion separate from playback.
// Developer-only parts (model badge, check log) show with ?dev in the address.
if (new URLSearchParams(location.search).has("dev")) document.body.classList.add("dev");
const CHECK_DISPLAY_SOURCE = "checkpoint";
const completed = new Set();
const played = new Set();
const skipped = new Set();
const previewChecks = () =>
  CHECK_DISPLAY_SOURCE === "playback-preview" ? played : null;
const controls = [
  "start",
  "back",
  "replay",
  "next",
  "playPause",
  "seek",
  "rate",
  "mute",
];
const enable = (on) => controls.forEach((id) => ($(id).disabled = !on));
// Before "Start following" the video plays freely; the step shown follows the video time.
// sync.cur is not changed, so Start still begins where the guide was set.
let previewIndex = null;
const stepAt = (time) => {
  const steps = tutorial?.steps || [];
  const i = steps.findIndex((s) => time >= s.start && time < s.end);
  return i >= 0 ? i : time < (steps[0]?.start ?? 0) ? 0 : Math.max(0, steps.findLastIndex((s) => time >= s.start));
};
const render = () => {
  const shown = !sync.started && previewIndex !== null ? previewIndex : sync.cur;
  ui.renderSteps(tutorial, shown, trackAction("select_step", (i) => sync.selectStep(i)), completed, previewChecks());
  ui.updateStepChecks(completed, previewChecks(), skipped);
};
sync
  .on("step", ({ step }) => {
    ui.setGuideExample(step);
    render();
  })
  .on("controls", ui.setControls)
  .on("complete", ({ index, last }) => ui.celebrate(index, last))
  .on("skip", ({ index, auto, completionPending }) => {
    if (auto && !completionPending) study.recordStepOutcome(index, "manual_next");
    if (!completed.has(index)) skipped.add(index);
    render();
  })
  .on("revoke", ({ index }) => {
    study.recordStepOutcome(index, "undo_advance");
    completed.delete(index);
    skipped.delete(index);
    render();
  })
  .on("stay", ({ index }) => study.recordStepOutcome(index, "stay_on_step"))
  .on("restart", () => { completed.clear(); skipped.clear(); render(); })
  .on("segment-end", ({ step }) => markFinishedPlayback(step, player.time()))
  .on("motion", ui.setWorkStatus)
  .on("check-request", (request) => {
    study.recordCheck(request);
    ui.addCheckRequest(request);
  })
  .on("check-response", ui.updateCheckResponse)
  .on("check", (data) => {
    if (data.hits >= sync.opts.need && !data.result.mock) {
      completed.add(data.step.index);
      render();
    }
  })
  .on("auto", ({ type, step, detail }) => {
    if (!study.active) return;
    if (type === "auto_advance") study.recordStepOutcome(step, type);
    studyEvents.auto(type, step ?? "", detail ?? "");
  })
  .on("status", ({ state, text, onVideo }) => {
    ui.setStatus(state, text, onVideo);
    ui.setSession(sync.running);
  });
let devValues = { mask: true };
const devPanel = bindDevPanel((values) => {
  devValues = values;
  Object.assign(sync.opts, {
    need: values.need,
    slowAfter: values.slowAfter,
    slowRate: values.slowRate,
    trickySlow: values.trickySlow,
    noticeSec: values.noticeSec,
    mirrorOk: values.mirrorOk,
  });
  setHandMoveLimit(values.handMove);
  placeMask();
});
$("openDev").onclick = () => devPanel.open();
sync.on("rate", (rate) => {
  if ($("rate")) $("rate").value = String(rate);
});

// Hide the tutorial's on-screen diagram. mask is [x, y, w, h] as fractions of the video
// frame; YouTube letterboxes a 16:9 video inside the host, so map to that frame first.
function placeMask() {
  const el = $("videoMask");
  const m = devValues.mask ? tutorial?.mask : null;
  if (!el || !m || m.length !== 4 || !$("playerEmpty").hidden) {
    if (el) el.hidden = true;
    return;
  }
  const host = el.parentElement.getBoundingClientRect();
  const w = Math.min(host.width, (host.height * 16) / 9);
  const h = (w * 9) / 16;
  const left = (host.width - w) / 2;
  const top = (host.height - h) / 2;
  Object.assign(el.style, {
    left: `${left + m[0] * w}px`,
    top: `${top + m[1] * h}px`,
    width: `${m[2] * w}px`,
    height: `${m[3] * h}px`,
    background: tutorial?.mask_color || "",
  });
  el.hidden = false;
}
new ResizeObserver(placeMask).observe(document.querySelector(".player-host"));

async function openTutorial(nextTutorial, version) {
  if (!nextTutorial.steps?.length)
    throw new Error("No steps were found. Try another tutorial.");
  // Render saved analysis and reference images immediately. Playback initialization
  // must not hide valid step data when YouTube is slow or unavailable.
  tutorial = nextTutorial;
  previewIndex = null;
  linkField(false);
  $("videoMask").hidden = true;
  analyzed = false;
  completed.clear();
  skipped.clear();
  played.clear();
  ui.resetLog();
  sync.setTutorial(tutorial);
  ui.setStatus(
    "checking",
    `${tutorial.steps.length} steps loaded · Connecting video…`,
  );
  try {
    await player.load(nextTutorial.source.video_id);
    if (version !== loadVersion) return;
    player.pause();
    player.seek(tutorial.steps[0].start);
    $("playerEmpty").hidden = true;
    placeMask();
    analyzed = true;
    enable(true);
    const rates = player.rates();
    Array.from($("rate").options).forEach(
      (option) => (option.disabled = !rates.includes(Number(option.value))),
    );
    $("rate").value = "1";
    ui.setStatus(
      "idle",
      tutorial.created_by === "sample" ? "Sample steps (demo)" : "",
    );
  } catch (error) {
    if (version !== loadVersion) return;
    ui.setStatus("error", `Steps loaded. ${error.message}`);
    throw error;
  }
}
$("analyzeForm").onsubmit = async (e) => {
  e.preventDefault();
  const url = $("url").value.trim();
  if (!url || $("analyze").disabled) return;
  const version = ++loadVersion;
  endStudy("new_analysis");
  sync.stop();
  enable(false);
  $("analyze").disabled = true;
  $("analyze").textContent = "Analyzing…";
  analyzeNote("Analyzing video…");
  const vid = (url.match(
    /(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{11})/,
  ) || [])[1];
  const poll =
    vid &&
    setInterval(async () => {
      const p = await api.analyzeStatus(vid).catch(() => null);
      if (p?.detail && !["done", "idle", "error"].includes(p.stage))
        analyzeNote(p.detail + "…");
    }, 1000);
  try {
    const nextTutorial = await api.analyze(url);
    if (version !== loadVersion) return;
    await openTutorial(nextTutorial, version);
    markQuickPick(nextTutorial.source.video_id);
    analyzeNote("");
    try {
      localStorage.setItem(
        "followsync:last-video",
        nextTutorial.source.video_id,
      );
    } catch {
      /* Storage can be unavailable in private browsing. */
    }
  } catch (error) {
    analyzeNote(error.message, true);
    // A failed replacement analysis leaves the previously loaded tutorial usable.
    enable(analyzed);
  } finally {
    clearInterval(poll);
    $("analyze").disabled = false;
    $("analyze").textContent = "Analyze";
  }
};
function exportStudy(report) {
  void downloadStudyReport(report).catch((error) => {
    ui.setStatus("error", `Study download failed · ${error.message}`);
  });
}

let screenRecorder = null;

function endStudy(reason) {
  const recorder = screenRecorder;
  screenRecorder = null;
  recorder?.stop(); // logs "stopped" before the timeline is closed
  const extra = studyEvents.finish();
  if (recorder?.startedAt) extra.summary = { ...(extra.summary || {}), recording_started_at: recorder.startedAt };
  const report = study.finish(reason, extra);
  if (!report) return;
  lastStudyReport = report;
  $("finishSession").hidden = true;
  $("downloadStudyReport").hidden = false;
  $("downloadStudyReport").textContent = report.checks.length || report.extraFiles?.length
    ? "Download last session ZIP"
    : "Download last session CSV";
  // Wait for the recorder to hand over its last chunk, then export once with the video inside.
  void (recorder ? recorder.bytes() : Promise.resolve(null))
    .catch(() => null)
    .then((bytes) => {
      if (bytes?.length) {
        report.binaryFiles = [{ name: "screen-recording.webm", bytes }];
        $("downloadStudyReport").textContent = "Download last session ZIP";
      }
      exportStudy(report);
    });
}

function startOrResume() {
  const restarting = sync.finished;
  if (!sync.start()) return;
  if (restarting) endStudy("restarted");
  if (study.active) {
    study.record("resume");
    studyEvents.manual("resume", sync.step?.index ?? "");
    return;
  }
  ui.resetLog();
  study.start({ participantId: $("participantId").value, tutorial });
  studyEvents.start(sync.opts.auto ? "Visual" : "Manual");
  screenRecorder = new ScreenRecorder(
    (detail) => studyEvents.add("system", "screen_recording", sync.step?.index ?? "", detail),
    (on) => { $("recIndicator").hidden = !on; },
  );
  screenRecorder.start();
  $("finishSession").hidden = false;
}

$("start").onclick = startOrResume;
$("finishSession").onclick = () => {
  if (!study.active) return;
  endStudy("observer_finished");
  sync.finishSession();
};
$("downloadStudyReport").onclick = () => {
  if (lastStudyReport) exportStudy(lastStudyReport);
};
$("back").onclick = trackAction("previous_step", () => sync.back());
$("replay").onclick = trackAction("replay_step", () => sync.replay());
$("next").onclick = trackAction("next_step", () => sync.next());
$("auto").onchange = trackAction("toggle_auto_guide", (e) => {
  sync.setAuto(e.target.checked);
  studyEvents.setMode(e.target.checked ? "Visual" : "Manual");
});
$("stayStep").onclick = trackAction("stay_on_step", () => sync.stay());
// Same button, logged by what it did: kept the step (before moving on) or went back (after).
const stayAction = trackAction("stay_on_step", () => sync.stay());
const undoAction = trackAction("undo_advance", () => sync.undoAdvance());
$("undoAdvance").onclick = (e) => (ui.notDoneAction() === "stay" ? stayAction(e) : undoAction(e));
$("resumeGuide").onclick = trackAction("resume_auto_guide", () => sync.resumeGuide());
$("pauseGuide").onclick = trackAction("pause_auto_guide", () => sync.pauseGuide());
$("skipFromHelp").onclick = $("next").onclick;
$("showGuideExample").onclick = () => ui.setGuideExampleOpen($("guideExample").hidden);
$("playPause").onclick = () => {
  if (sync.running) {
    study.record("pause");
    if (study.active) studyEvents.manual("pause", sync.step?.index ?? "");
    sync.pause();
  } else {
    startOrResume();
  }
};
ui.onActionClick(trackAction("select_action", (t) => {
  if (sync.started) sync.replayAction(t);
  else player.seek(t);
}));
$("seek").oninput = (e) => sync.seek((Number(e.target.value) / 100) * player.duration());
$("seek").onchange = () => {
  study.record("seek");
  if (study.active) studyEvents.manual("seek", sync.step?.index ?? "");
};
$("rate").onchange = trackAction("change_speed", (e) => sync.setRate(Number(e.target.value)));
$("mute").onclick = trackAction("toggle_mute", () => {
  player.toggleMute();
  $("mute").setAttribute(
    "aria-label",
    player.isMuted() ? "Unmute video" : "Mute video",
  );
  $("mute").setAttribute("aria-pressed", String(player.isMuted()));
});
$("fullscreen").onclick = trackAction("toggle_fullscreen", async () => {
  try {
    document.fullscreenElement
      ? await document.exitFullscreen()
      : await $("videoStage").requestFullscreen();
  } catch {
    ui.setStatus("idle", "Full screen is not available in this browser.");
  }
});
async function listCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const selected =
    camera.stream?.getVideoTracks()[0]?.getSettings().deviceId ||
    $("camSel").value;
  const cams = await Camera.list();
  $("camSel").replaceChildren(
    ...(cams.length
      ? cams.map(
          (cam, i) => new Option(cam.label || `Camera ${i + 1}`, cam.deviceId),
        )
      : [new Option("Default camera", "")]),
  );
  if (selected && cams.some((cam) => cam.deviceId === selected))
    $("camSel").value = selected;
}
async function startCamera() {
  $("camOn").disabled = true;
  endPhonePairing();
  sync.resetChecks();
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("Use HTTPS or localhost to connect your camera.");
    await camera.start($("camSel").value || undefined);
    ui.setCamera(true);
    await listCameras();
    camera.stream?.getVideoTracks().forEach((track) =>
      track.addEventListener("ended", () => {
        camera.stop();
        if (sync.running && sync.opts.auto) sync.pause("Camera disconnected · Reconnect, then choose Resume.");
        ui.setCamera(false);
      }),
    );
  } catch (error) {
    camera.stop();
    ui.setCamera(false);
    ui.setStatus("error", "Camera: " + error.message);
  } finally {
    $("camOn").disabled = false;
  }
}
$("camOn").onclick = () => {
  if (camera.usingPhone) {
    endPhonePairing();
    ui.setCamera(false);
  } else if (camera.on) {
    camera.stop();
    $("cam").srcObject = null;
    ui.setCamera(false);
  } else startCamera();
};
$("camSel").onchange = () => {
  if (camera.on) startCamera();
};
navigator.mediaDevices?.addEventListener?.("devicechange", () =>
  listCameras().catch(() => {}),
);
listCameras().catch(() => {});
$("mirrorCamera").onchange = (e) =>
  $("cam").classList.toggle("unmirrored", !e.target.checked);
$("timelineToggle").onclick = () => {
  const expanded = $("timelineToggle").getAttribute("aria-expanded") === "true";
  $("timelineToggle").setAttribute("aria-expanded", String(!expanded));
  $("timelineBody").hidden = expanded;
};
$("settings").onclick = () =>
  $("settingsDialog").showModal();
$("closeSettings").onclick = () => $("settingsDialog").close();
$("settingsDialog").onclick = (e) => {
  if (e.target === $("settingsDialog")) {
    const r = e.target.getBoundingClientRect();
    if (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      e.target.close();
  }
};
// Design preview: reaching the selected segment's end counts, including seeking.
// Yoono's real completion event replaces this path in checkpoint mode.
function markFinishedPlayback(step, time) {
  if (CHECK_DISPLAY_SOURCE !== "playback-preview" || !step) return;
  if (time >= step.end && !played.has(step.index)) {
    played.add(step.index);
    ui.updateStepChecks(completed, previewChecks());
  }
}
// Timer updates native playback state too (e.g. YouTube keyboard commands).
setInterval(() => {
  if (!player.ready || !tutorial) return;
  ui.updateTime(
    player.time(),
    player.duration() ||
      tutorial.source.duration ||
      tutorial.steps.at(-1)?.end ||
      0,
    tutorial,
  );
  if (!sync.started) {
    const i = stepAt(player.time());
    if (i !== previewIndex) { previewIndex = i; render(); }
  } else if (previewIndex !== null) {
    // Start pressed: show the step the guide is actually on, not the previewed one.
    previewIndex = null;
    render();
  }
  const playing = player.isPlaying();
  // The unified control follows session state, not transient buffering or segment holds.
  if (sync.running && sync.opts.auto && !camera.on) sync.pause("Camera disconnected · Reconnect, then choose Resume.");
  markFinishedPlayback(sync.step, player.time());
}, 250);
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (tutorial) render();
  }, 150);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && sync.running) sync.pause("Paused · Choose Resume when you return.");
});
window.addEventListener("pagehide", () => {
  sync.stop();
  camera.stop();
});
api
  .health()
  .then(ui.setMode)
  .catch(() => {
    $("mode").textContent = "Offline";
    ui.setStatus(
      "error",
      "Cannot reach the server. Check the backend connection.",
    );
  });
$("url").value = "https://www.youtube.com/watch?v=Vlb2udqPx-M";

// Reopen an existing tutorial without running Analyze or incurring model costs.
(async function restoreSavedTutorial() {
  const version = loadVersion;
  let videoId = "Vlb2udqPx-M";
  try {
    const saved = localStorage.getItem("followsync:last-video");
    // b29eyGD81LQ (pre-creased PoC frog) is no longer used as a test video.
    if (/^[A-Za-z0-9_-]{11}$/.test(saved || "") && saved !== "b29eyGD81LQ") videoId = saved;
  } catch {
    /* Use the bundled example when storage is disabled. */
  }
  try {
    const saved = await api.tutorial(videoId);
    if (!saved || version !== loadVersion) return;
    $("url").value = saved.source.url;
    await openTutorial(saved, version);
    markQuickPick(saved.source.video_id);
  } catch (error) {
    if (version === loadVersion)
      ui.setStatus(
        "error",
        tutorial ? `Steps loaded. ${error.message}` : error.message,
      );
  }
})();

// Video controls fade out while you watch (like YouTube) and come back on hover.
// Mouse moves inside the YouTube frame are not visible to this page, so entering the
// video or hovering the bottom bar brings the controls back.
(function autoHideControls() {
  const stage = document.querySelector(".video-stage");
  if (!stage) return;
  let timer;
  const show = () => {
    stage.classList.remove("controls-idle");
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (player.isPlaying() && !stage.matches(":focus-within") && document.activeElement !== $("seek")) stage.classList.add("controls-idle");
    }, 2500);
  };
  for (const type of ["mouseenter", "mousemove", "pointerdown", "focusin"]) stage.addEventListener(type, show);
  stage.addEventListener("mouseleave", () => { clearTimeout(timer); timer = setTimeout(() => player.isPlaying() && stage.classList.add("controls-idle"), 800); });
  // Paused: controls stay, like YouTube. Playing again: they fade after a moment.
  let wasPlaying = false;
  setInterval(() => {
    const playing = player.isPlaying();
    if (!playing) stage.classList.remove("controls-idle");
    else if (!wasPlaying) show();
    wasPlaying = playing;
  }, 400);
  show();
})();

// The long link field is only needed to enter a video. Once one is loaded it folds
// into a small "Change video" button; pressing it opens the field again.
let linkBefore = "";
function linkField(open) {
  $("analyzeForm").classList.toggle("collapsed", !open);
  if (!open) return;
  linkBefore = $("url").value;
  $("url").focus();
  $("url").select();
}
$("changeVideo").addEventListener("click", () => linkField(true));
// The two study tutorials load with one click, no link to paste.
document.querySelectorAll(".quick-pick [data-video]").forEach((b) =>
  b.addEventListener("click", () => {
    if ($("analyze").disabled) return;
    $("url").value = "https://www.youtube.com/watch?v=" + b.dataset.video;
    $("analyzeForm").requestSubmit();
  }),
);
function markQuickPick(vid) {
  document.querySelectorAll(".quick-pick [data-video]").forEach((b) =>
    b.classList.toggle("active", b.dataset.video === vid));
}
$("url").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && tutorial) { $("url").value = linkBefore; linkField(false); }
});
// Clicking away without changing the link folds it back.
$("analyzeForm").addEventListener("focusout", () => setTimeout(() => {
  if (tutorial && !$("analyzeForm").contains(document.activeElement) && $("url").value === linkBefore) linkField(false);
}, 150));

// Analysis progress and errors show next to the Analyze button, where the user just clicked.
function analyzeNote(text, error = false) {
  $("analyzeNote").textContent = text;
  $("analyzeNote").title = text; // long errors are cut on screen; the full text shows on hover
  $("analyzeNote").hidden = !text;
  $("analyzeNote").classList.toggle("error", error);
  if (error) linkField(true);
}

// Clicking the video itself used to pause YouTube directly, which the session report could not see.
// A clear layer over the video sends that click through our own Pause / Resume instead.
$("videoClick").addEventListener("click", () => {
  if (sync.started && !sync.finished) $("playPause").click();
  else if (player.ready) player.isPlaying() ? player.pause() : player.play();
});
