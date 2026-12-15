// Presentation layer. Backend schemas and the existing rendering exports stay compatible.
const $ = (id) => document.getElementById(id);
export const fmt = (t) =>
  `${String(Math.floor(Math.max(0, t || 0) / 60)).padStart(2, "0")}:${String(Math.floor(Math.max(0, t || 0) % 60)).padStart(2, "0")}`;
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const icon = (name) =>
  `<img class="icon" src="assets/icons/${name}.png" alt="" aria-hidden="true">`;
export const reference = (step) => {
  const raw = step?.ref_frames?.at(-1);
  if (!raw) return "";
  try {
    const url = new URL(raw, location.href);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
};
function image(step, alt) {
  const src = reference(step);
  return src
    ? `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy">`
    : icon("fold");
}
function handleBrokenImages(el) {
  el.querySelectorAll("img").forEach((img) =>
    img.addEventListener(
      "error",
      () => {
        const parent = img.parentElement;
        img.remove();
        parent.insertAdjacentHTML("beforeend", icon("fold"));
      },
      { once: true },
    ),
  );
}
export function renderSteps(
  tutorial,
  cur,
  onPick,
  completed = new Set(),
  previewPlayed = null,
) {
  const steps = tutorial?.steps || [];
  const el = $("steps");
  $("timelineEmpty").hidden = steps.length > 0;
  $("stepOverlay").hidden = !steps.length;
  $("stepCount").textContent = steps.length
    ? `${cur + 1} of ${steps.length}`
    : "No steps yet";
  $("tutorialTitle").textContent = tutorial?.source.title || "Tutorial";
  $("tutorialTitle").title = tutorial?.source.title || "Tutorial";
  el.innerHTML = steps
    .map(
      (s, i) =>
        `<li class="${i === cur ? "on" : ""}"><button type="button" class="step-button" data-i="${i}" ${i === cur ? 'aria-current="step"' : ""} aria-label="Step ${esc(s.index)}: ${esc(s.title)}"><span class="step-thumb">${image(s, s.title + " reference")}</span><span class="step-caption"><span class="step-number">${String(s.index).padStart(2, "0")}</span><b>${esc(s.title)}</b><span class="step-progress" data-step-index="${s.index}"></span></span><span class="step-time">${fmt(s.start)} – ${fmt(s.end)}</span></button></li>`,
    )
    .join("");
  updateStepChecks(completed, previewPlayed);
  // The step list can be redrawn mid-animation (moving on): pick the line drawing up where it was.
  if (drawFx && performance.now() - drawFx.at < DRAW_MS) drawStepBorder(drawFx.index, drawFx.at);
  $("checkDisplayLabel").textContent = previewPlayed
    ? "Playback preview"
    : "Checkpoint checks";
  $("checkDisplayLabel").title = previewPlayed
    ? "Temporary checks show that a segment has reached its end, including seeking, not that the task is complete."
    : "Checks appear after checkpoint completion is confirmed.";
  el.onclick = (e) => {
    const button = e.target.closest("[data-i]");
    if (button) onPick(Number(button.dataset.i));
  };
  const width = Math.max(
    $("timelineScroll").clientWidth - 4,
    steps.length * 133,
  );
  $("timelineCanvas").style.width = `${width}px`;
  $("ruler").innerHTML =
    steps
      .map(
        (s, i) =>
          `<span style="left:${(i / steps.length) * 100}%">${fmt(s.start)}</span>`,
      )
      .join("") +
    (steps.length
      ? `<span style="left:100%">${fmt(steps.at(-1).end)}</span>`
      : "") +
    steps
      .map((st, i) =>
        (st.actions || [])
          .map((a) => {
            const f = Math.max(0, Math.min(1, (a.t - st.start) / Math.max(0.1, st.end - st.start)));
            return `<i class="action-tick" style="left:${((i + f) / steps.length) * 100}%" title="${esc(fmt(a.t) + " " + a.text)}"></i>`;
          })
          .join(""),
      )
      .join("");
  const s = steps[cur];
  if (!s) return;
  $("overlayNumber").textContent =
    `Step ${String(s.index).padStart(2, "0")} / ${String(steps.length).padStart(2, "0")}`;
  $("overlayTitle").textContent = s.title;
  $("currentTitle").textContent =
    `${String(s.index).padStart(2, "0")}  ${s.title}`;
  $("currentGoal").textContent = s.goal;
  $("currentReference").hidden = !reference(s);
  $("currentReference").innerHTML = reference(s)
    ? image(s, `Completed state for ${s.title}`)
    : "";
  $("currentTricky").hidden = !s.tricky;
  renderActions(s);
  handleBrokenImages(el);
  handleBrokenImages($("currentReference"));
  // Keep the chosen step visible without moving the whole page.
  const selected = el.children[cur];
  if (selected) {
    const scroller = $("timelineScroll");
    if (
      selected.offsetLeft < scroller.scrollLeft ||
      selected.offsetLeft + selected.offsetWidth >
        scroller.scrollLeft + scroller.clientWidth
    ) {
      scroller.scrollLeft = Math.max(
        0,
        selected.offsetLeft -
          scroller.clientWidth / 2 +
          selected.offsetWidth / 2,
      );
    }
  }
}
// A single presentation hook for the future checkpoint integration.
export function updateStepChecks(completed, previewPlayed = null, skipped = new Set()) {
  $("steps")
    .querySelectorAll(".step-progress")
    .forEach((box) => {
      const index = Number(box.dataset.stepIndex);
      const confirmed = completed.has(index);
      const played = !confirmed && !!previewPlayed?.has(index);
      const checked = confirmed || played;
      const label = confirmed
        ? "Checkpoint confirmed"
        : played
          ? "Reached end · preview check"
          : skipped.has(index) ? "Skipped · Not confirmed" : "Not checked";
      box.classList.toggle("step-check", checked);
      box.dataset.checkState = confirmed
        ? "confirmed"
        : played
          ? "played"
          : skipped.has(index) ? "skipped" : "empty";
      box.setAttribute("aria-label", label);
      box.title = label;
      box.innerHTML = checked ? icon("check") : skipped.has(index) ? "–" : "";
    });
}
// Second layer of the analysis: the actions inside the current step, with the one playing now marked.
let shownActions = [];
function renderActions(step) {
  shownActions = (step.actions || []).map((a) => a.t);
  $("currentActionsBox").hidden = !shownActions.length;
  $("currentActions").innerHTML = (step.actions || [])
    .map((a, i) => `<li data-i="${i}" role="button" tabindex="0" title="Watch this action again" class="${a.image ? "has-image" : ""}">${a.image ? `<img class="action-image" src="${esc(a.image)}" alt="" loading="lazy">` : ""}<span class="action-time">${fmt(a.t)}</span><span class="action-text">${esc(a.text)}</span></li>`)
    .join("");
  markedAction = null;
  $("currentActions").style.paddingBlock = "";
  $("currentActions").scrollTop = 0;
}
// Tapping an action plays the video from that action (pilot 12/12: people wanted to re-watch
// only the part they missed). The step loop is unchanged.
let actionHandler = null;
export function onActionClick(fn) {
  actionHandler = fn;
  const list = $("currentActions");
  const fire = (e) => {
    const li = e.target.closest("li[data-i]");
    if (!li || !actionHandler) return;
    actionHandler(shownActions[Number(li.dataset.i)], Number(li.dataset.i));
  };
  list.onclick = fire;
  list.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fire(e); } };
}
let markedAction = null;
let actionScrollHoldUntil = 0;
function markAction(time) {
  const list = $("currentActions");
  const items = [...list.children];
  let on = -1;
  shownActions.forEach((t, i) => { if (time >= t - 0.25) on = i; });
  if (on === markedAction && items.length) return;
  markedAction = on;
  items.forEach((li, i) => {
    li.classList.toggle("on", i === on);
    li.classList.toggle("past", i < on);
  });
  // Keep the current action in the middle of the fixed box, with the one before and after visible.
  // If the user scrolled the box themselves, leave it alone for a few seconds.
  if (performance.now() < actionScrollHoldUntil) return;
  const li = items[Math.max(0, on)];
  if (!li) return;
  // Move only when the current action is not fully in view: re-centering on every change made the
  // list with photos sway up and down (12/12, 현지).
  const top = li.offsetTop, bottom = top + li.offsetHeight;
  if (top >= list.scrollTop && bottom <= list.scrollTop + list.clientHeight) return;
  list.scrollTo({ top: Math.max(0, top - 4), behavior: "smooth" });
}
for (const type of ["wheel", "touchmove"])
  $("currentActions").addEventListener(type, () => (actionScrollHoldUntil = performance.now() + 4000), { passive: true });
export function updateTime(time, duration, tutorial) {
  markAction(time);
  $("videoTime").textContent = `${fmt(time)} / ${fmt(duration)}`;
  if (document.activeElement !== $("seek"))
    $("seek").value = duration > 0 ? (time / duration) * 100 : 0;
  const steps = tutorial?.steps || [];
  $("playhead").hidden = !steps.length;
  if (!steps.length) return;
  let index = steps.findIndex((s) => time >= s.start && time < s.end);
  if (index < 0)
    index =
      time < steps[0].start ? 0 : steps.findLastIndex((s) => time >= s.start);
  const step = steps[Math.max(0, index)];
  const fraction = Math.max(
    0,
    Math.min(1, (time - step.start) / Math.max(0.1, step.end - step.start)),
  );
  $("playhead").style.left =
    `${Math.min(100, ((Math.max(0, index) + fraction) / steps.length) * 100)}%`;
  $("playheadTime").textContent = fmt(time);
}
// Short notices about a change in the video (moving on, slower, replaying) show on the video,
// bottom left, for a few seconds. Everything else stays in the status line under the camera.
let noticeTimer;
function videoToast() {
  $("videoToast").hidden = !$("videoNotice").textContent && $("interactionActions").hidden;
}
function videoNotice(text) {
  clearTimeout(noticeTimer);
  $("videoNotice").textContent = text;
  videoToast();
  noticeTimer = setTimeout(() => { $("videoNotice").textContent = ""; videoToast(); }, 3500);
}
// Which action the single "I'm not done yet" button does right now.
let notDoneMode = "undo";
export const notDoneAction = () => notDoneMode;
export function setStatus(state, text, onVideo = false) {
  if (onVideo && text) {
    videoNotice(text);
    text = "";
  }
  // One status line under the camera: what the check saw and what happens next.
  // Empty text hides it (step number, speed and review state are shown elsewhere).
  $("status").dataset.state = state;
  $("statusText").textContent = text || "";
  $("status").hidden = !text;
  // The camera hint is the fallback line; hide it while the status says something.
  $("cameraHint").hidden = !!text;
}
export function setSession(running) {
  // Playback and guidance use the same Pause / Resume control.
  setPlaying(running);
}
export function setPlaying(playing) {
  const label = playing ? "Pause" : "Resume";
  $("playPause").innerHTML = `${icon(playing ? "pause" : "play")}<span>${label}</span>`;
  $("playPause").setAttribute("aria-label", label);
  $("playPause").title = label;
}
export function setControls(state) {
  $("start").hidden = state.started && !state.finished;
  $("start").innerHTML = `${icon("play")}<span>${state.finished ? "Start again" : "Start following"}</span>`;
  $("playPause").hidden = !state.started || state.finished;
  setPlaying(state.running);
  const showTools = state.auto && state.started && !state.finished;
  $("guideState").textContent = !state.auto ? "Manual playback"
    : (state.reviewing || (showTools && !state.running)) ? "Auto guide paused" : "Auto guide on";
  // One "I'm not done yet" button: during the move-on notice it keeps the step,
  // right after moving on it goes back. (Stay on this step was merged into it on 12/11.)
  $("stayStep").hidden = true;
  $("undoAdvance").hidden = !(state.notice || state.canUndo);
  $("guideTools").hidden = !showTools;
  $("resumeGuide").hidden = !(showTools && state.reviewing);
  $("pauseGuide").hidden = !(showTools && state.recovering && state.running && !state.reviewing);
  $("guideTools").classList.toggle("is-recovery", state.recovering);
  $("interactionActions").hidden = !(state.notice || state.canUndo);
  notDoneMode = state.notice ? "stay" : "undo";
  $("interactionHint").textContent = state.reviewing ? "Reviewing · Auto guide paused"
    : !state.running ? "Playback paused"
    : state.checkingAfterReplay ? "Replaying this step before the next check"
    : state.loops ? `Repeating current step · Replay ${state.loops}` : "Following current step";
  const helpOn = showTools && state.running && !state.reviewing;
  $("checkHelp").hidden = !(helpOn && (state.showCheckHelp || state.showShapeHelp));
  // Can't see the paper -> placement hint and manual next. Still folding after repeats -> completed fold.
  $("checkHelpText").hidden = !state.showCheckHelp;
  $("skipFromHelp").hidden = !state.showCheckHelp;
  $("showGuideExample").hidden = !(state.showShapeHelp && hasGuideExample);
  if ($("checkHelp").hidden || !state.showShapeHelp) setGuideExampleOpen(false);
  videoToast();
}
let hasGuideExample = false;
export function setGuideExample(step) {
  setGuideExampleOpen(false);
  const src = reference(step);
  hasGuideExample = !!src;
  $("showGuideExample").hidden = !src;
  if (src) $("guideExampleImage").src = src;
  else $("guideExampleImage").removeAttribute("src");
}
export function setGuideExampleOpen(open) {
  $("guideExample").hidden = !open;
  $("showGuideExample").setAttribute("aria-expanded", String(open));
}
export function setCamera(on) {
  $("cameraEmpty").hidden = on;
  $("cameraState").classList.toggle("on", on);
  $("cameraState").innerHTML = `<i></i>${on ? "Live" : "Off"}`;
  $("camOn").innerHTML =
    `${icon(on ? "camera-off" : "camera")}<span>${on ? "Disconnect" : "Connect camera"}</span>`;
  $("camOn").setAttribute(
    "aria-label",
    on ? "Disconnect camera" : "Connect camera",
  );
  $("cameraHint").textContent = on
    ? "Keep the paper visible. A brief pause in your work triggers a check."
    : "Your camera is off. You can still explore the tutorial.";
}
const rows = [];
let logEntries = new WeakMap();
const logTimeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
export function resetLog() {
  rows.length = 0;
  logEntries = new WeakMap();
  $("stat").textContent = "";
  $("log").innerHTML =
    '<p class="empty-log">Progress checks will appear here during your session.</p>';
}
const phaseLabel = { completed: "Complete", in_progress: "Still folding", uncertain: "Uncertain", wrong: "Wrong" };

const workLabels = {
  loading: "Loading hand tracking…",
  waiting: "Waiting for movement",
  working: "Working",
  paused: "Work paused",
  checking: "Checking",
  unavailable: "Hand tracking unavailable · use Skip step to continue",
};

export function setWorkStatus(state) {
  const element = $("workStatus");
  element.dataset.state = state;
  element.textContent = workLabels[state] ?? "";
  element.hidden = state === "idle";
}

export function addCheckRequest(request) {
  const row = {
    timestamp: new Date(request.requestedAt),
    step: request.stepIndex,
    title: request.stepTitle,
    status: "pending",
  };
  logEntries.set(request, row);
  rows.unshift(row);
  renderCheckLog();
}

export function updateCheckResponse(request) {
  const row = logEntries.get(request);
  if (!row) return;
  Object.assign(row, request.result, {
    status: request.status,
    latency: request.elapsedMs,
    error: request.error,
  });
  renderCheckLog();
}

function checkLabel(row) {
  if (row.status === "pending") return "Checking…";
  if (row.status === "error") return "Request failed";
  const phase = phaseLabel[row.phase] || "No result";
  const status = row.status === "discarded" ? " · Not applied" : row.status === "too_early" ? " · Too early (video not watched yet)" : "";
  return `${phase}${row.mock ? " (mock)" : ""}${status}`;
}

function renderCheckLog() {
  const replies = rows.filter((row) => row.latency !== undefined);
  const avg = replies.length && Math.round(replies.reduce((total, row) => total + row.latency, 0) / replies.length);
  $("stat").textContent = `${rows.length} requests${replies.length ? ` · avg ${avg} ms` : ""}`;
  $("log").innerHTML = rows
    .slice(0, 80)
    .map((r) => `
      <details class="log-row ${r.completed && r.status === "applied" ? "ok" : "no"}">
        <summary>
          <span class="check-mark">${r.completed && r.status === "applied" ? icon("check") : "·"}</span>
          <b>${String(r.step).padStart(2, "0")}</b>
          <span class="log-result">${esc(r.title)} · ${checkLabel(r)}</span>
          <span class="log-timing">
            <time datetime="${r.timestamp.toISOString()}">${esc(logTimeFormat.format(r.timestamp))}</time>
            <span>${r.latency === undefined ? "—" : `${r.latency} ms`}</span>
          </span>
        </summary>
        <p>${esc(r.error || r.reason || checkLabel(r))}${Number.isFinite(r.confidence) ? `<br>Confidence ${r.confidence.toFixed(2)}` : ""}</p>
      </details>
    `)
    .join("");
}
export function setMode(health) {
  $("mode").textContent = health.mock ? "Demo mode" : health.check_model;
  $("mode").title = health.mock
    ? "Mock checks and sample steps; not real AI evaluation."
    : "AI checks: " + health.check_model;
  // Without an API key the server quietly fakes every check. Say so loudly, so a test
  // is never run on fake checks by mistake (the 12/15 user test was).
  document.getElementById("demoBanner")?.remove();
  if (health.mock) {
    const b = document.createElement("div");
    b.id = "demoBanner";
    b.className = "demo-banner";
    b.setAttribute("role", "alert");
    b.textContent =
      "DEMO MODE - AI checks are OFF (no API key on this server). Results are fake. " +
      "For user tests use https://followsync-rmpt.onrender.com/";
    document.body.prepend(b);
  }
}

// Completion moment (12/12): the whole video glows green, a big check sits in the middle and a short
// chime plays, so a finished step is felt without reading the small check on its card.
let chimeCtx = null;
function chime(notes = [[880, 0], [1318.5, 0.12]]) {
  try {
    chimeCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    const now = chimeCtx.currentTime;
    notes.forEach(([freq, at]) => {
      const osc = chimeCtx.createOscillator();
      const gain = chimeCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.25, now + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.5);
      osc.connect(gain).connect(chimeCtx.destination);
      osc.start(now + at);
      osc.stop(now + at + 0.55);
    });
  } catch {
    /* Sound is optional. */
  }
}
// The whole tutorial is done (12/14, 현지): a "well done" card that stays until it is closed, with a short
// rising chime and a burst of paper confetti.
function finishCard() {
  const stage = $("videoStage");
  if (!stage) return;
  stage.querySelector(".finish-card")?.remove();
  const total = stage.closest("body")?.querySelectorAll("#steps li").length || 0;
  const card = document.createElement("div");
  card.className = "finish-card";
  card.setAttribute("role", "status");
  card.innerHTML = `<div class="finish-confetti" aria-hidden="true">${Array.from({ length: 28 }, (_, i) =>
    `<i style="--x:${Math.round(Math.cos(i * 2.4) * (120 + (i % 5) * 30))}px;--y:${Math.round(Math.sin(i * 2.4) * (90 + (i % 4) * 25) - 40)}px;--r:${i * 47}deg;--d:${(i % 6) * 40}ms;--c:${["#22a55b", "#f5b400", "#3b82f6", "#ef4444", "#a855f7"][i % 5]}"></i>`).join("")}</div>
    <div class="finish-check" aria-hidden="true">✓</div>
    <div class="finish-title">Well done!</div>
    <div class="finish-sub">${total ? `All ${total} steps complete` : "All steps complete"}</div>
    <button type="button" class="finish-close">Close</button>`;
  card.querySelector(".finish-close").onclick = () => card.remove();
  stage.append(card);
  chime([[784, 0], [988, 0.12], [1175, 0.24], [1568, 0.38]]);
}

export function celebrate(index, last) {
  if (last) {
    drawStepBorder(index, performance.now());
    finishCard();
    return;
  }
  const stage = $("videoStage");
  const badge = $("completeBadge");
  if (!stage || !badge) return;
  $("completeBadgeText").textContent = last ? "All steps complete" : `Step ${index} complete`;
  stage.classList.remove("just-done");
  badge.hidden = false;
  void stage.offsetWidth; // restart the animation
  stage.classList.add("just-done");
  chime();
  drawStepBorder(index, performance.now());
  clearTimeout(celebrate.timer);
  celebrate.timer = setTimeout(() => {
    stage.classList.remove("just-done");
    badge.hidden = true;
  }, 1800);
}

// Completion on the step card: a green line runs once around the card, then the check pops (game-style).
const DRAW_MS = 900;
let drawFx = null;
function drawStepBorder(index, at) {
  drawFx = { index, at };
  const li = $("steps")?.querySelector(`.step-progress[data-step-index="${index}"]`)?.closest("li");
  const button = li?.querySelector(".step-button");
  if (!li || !button) return;
  li.querySelector(".draw-border")?.remove();
  const w = button.offsetWidth, h = button.offsetHeight;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "draw-border");
  svg.setAttribute("width", w);
  svg.setAttribute("height", h);
  svg.setAttribute("aria-hidden", "true");
  const rect = document.createElementNS(ns, "rect");
  rect.setAttribute("x", 1.5); rect.setAttribute("y", 1.5);
  rect.setAttribute("width", w - 3); rect.setAttribute("height", h - 3);
  rect.setAttribute("rx", 4);
  rect.setAttribute("pathLength", 100);
  svg.append(rect);
  const elapsed = performance.now() - at;
  svg.style.setProperty("--draw-delay", `${-elapsed}ms`);
  li.style.setProperty("--draw-delay", `${-elapsed}ms`);
  li.classList.add("drawing");
  li.append(svg);
  clearTimeout(drawStepBorder.timer);
  drawStepBorder.timer = setTimeout(() => {
    li.classList.remove("drawing");
    svg.remove();
    drawFx = null;
  }, Math.max(0, DRAW_MS - elapsed));
}
