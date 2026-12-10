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
  $("stepDetail").hidden = !steps.length;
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
      : "");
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
  $("detailImage").innerHTML = image(s, s.title);
  $("detailTitle").textContent =
    `Step ${String(s.index).padStart(2, "0")} · ${s.title}`;
  $("detailGoal").textContent = s.goal;
  $("detailTime").textContent = `${fmt(s.start)} – ${fmt(s.end)}`;
  handleBrokenImages(el);
  handleBrokenImages($("detailImage"));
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
export function updateStepChecks(completed, previewPlayed = null) {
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
          : "Not checked";
      box.classList.toggle("step-check", checked);
      box.dataset.checkState = confirmed
        ? "confirmed"
        : played
          ? "played"
          : "empty";
      box.setAttribute("aria-label", label);
      box.title = label;
      box.innerHTML = checked ? icon("check") : "";
    });
}
export function updateTime(time, duration, tutorial) {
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
export function setStatus(state, text) {
  $("status").dataset.state = state;
  $("statusText").textContent = text;
}
export function setSession(running) {
  $("start").innerHTML =
    `${icon(running ? "stop" : "play")}<span>${running ? "Stop session" : "Start session"}</span>`;
}
export function setPlaying(playing) {
  $("playPause").innerHTML = icon(playing ? "pause" : "play");
  $("playPause").setAttribute(
    "aria-label",
    playing ? "Pause video" : "Play video",
  );
  $("playPause").title = playing ? "Pause video" : "Play video";
}
export function setCamera(on) {
  $("cameraEmpty").hidden = on;
  $("cameraState").classList.toggle("on", on);
  $("cameraState").innerHTML = `<i></i>${on ? "Live" : "Off"}`;
  $("camOn").innerHTML =
    `${icon(on ? "camera-off" : "camera")}<span>${on ? "Disconnect" : "Connect"}</span>`;
  $("camOn").setAttribute(
    "aria-label",
    on ? "Turn camera off" : "Turn camera on",
  );
  $("cameraHint").textContent = on
    ? "Keep your work visible. Move your hands aside briefly at each checkpoint."
    : "Your camera is off. You can still explore the tutorial.";
}
const rows = [];
const logTimeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
export function resetLog() {
  rows.length = 0;
  $("stat").textContent = "";
  $("log").innerHTML =
    '<p class="empty-log">Progress checks will appear here during your session.</p>';
}
const phaseLabel = { completed: "Complete", uncertain: "Uncertain", wrong: "Wrong" };

const workLabels = {
  loading: "Loading hand tracking…",
  waiting: "Waiting for movement",
  working: "Working",
  paused: "Paused",
  checking: "Checking",
  unavailable: "Hand tracking unavailable · use Next to continue",
};

export function setWorkStatus(state) {
  const element = $("workStatus");
  element.dataset.state = state;
  element.textContent = workLabels[state] ?? "";
  element.hidden = state === "idle";
}

export function addLog({ result, step }) {
  rows.unshift({
    timestamp: new Date(),
    step: step.index,
    title: step.title,
    ...result,
  });
  const n = rows.length,
    avg = Math.round(rows.reduce((a, r) => a + (r.latency_ms || 0), 0) / n);
  $("stat").textContent = `${n} checks · avg ${avg} ms`;
  $("log").innerHTML = rows
    .slice(0, 80)
    .map((r) => `
      <details class="log-row ${r.completed ? "ok" : "no"}">
        <summary>
          <span class="check-mark">${r.completed ? icon("check") : "·"}</span>
          <b>${String(r.step).padStart(2, "0")}</b>
          <span class="log-result">${esc(r.title)} · ${phaseLabel[r.phase] || (r.completed ? "Complete" : "Not yet")}${r.mock ? " (mock)" : ""}</span>
          <span class="log-timing">
            <time datetime="${r.timestamp.toISOString()}">${esc(logTimeFormat.format(r.timestamp))}</time>
            <span>${Number(r.latency_ms || 0)} ms</span>
          </span>
        </summary>
        <p>${esc(r.reason)}<br>Confidence ${Number(r.confidence || 0).toFixed(2)}</p>
      </details>
    `)
    .join("");
}
export function setMode(health) {
  $("mode").textContent = health.mock ? "Demo mode" : health.check_model;
  $("mode").title = health.mock
    ? "Mock checks and sample steps; not real AI evaluation."
    : "AI checks: " + health.check_model;
}
