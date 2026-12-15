import { studyZip } from "./study-zip.js";

const MANUAL_ACTIONS = [
  "pause",
  "resume",
  "previous_step",
  "next_step",
  "replay_step",
  "seek",
  "select_step",
  "select_action",
  "stay_on_step",
  "undo_advance",
  "resume_auto_guide",
  "pause_auto_guide",
  "change_speed",
  "toggle_mute",
  "toggle_fullscreen",
  "toggle_auto_guide",
];

const STEP_RESULTS = {
  auto_advance: "success",
  undo_advance: "failure",
  stay_on_step: "failure",
  manual_next: "failure",
};

export class StudySession {
  constructor() {
    this.current = null;
  }

  get active() {
    return this.current !== null;
  }

  start({ participantId, tutorial }) {
    if (this.active) return;
    this.current = {
      participantId: participantId.trim(),
      tutorial,
      startedAt: new Date().toISOString(),
      startedClock: performance.now(),
      counts: Object.fromEntries(MANUAL_ACTIONS.map((action) => [action, 0])),
      checks: [],
      stepOutcomes: new Map(),
    };
  }

  record(action) {
    if (this.active) this.current.counts[action]++;
  }

  recordCheck(request) {
    if (this.active) this.current.checks.push(request);
  }

  recordStepOutcome(index, reason) {
    if (!this.active) return;
    const outcomes = this.current.stepOutcomes;
    const previous = outcomes.get(index)?.result;
    // Keep the first failure even after a later successful retry. A review skip
    // does not undo an earlier accepted automatic advance.
    if (previous === "failure" || (previous === "success" && reason === "manual_next")) return;
    outcomes.set(index, { result: STEP_RESULTS[reason], reason });
  }

  // extra: optional { summary, files } from study-events.js (mode column, events.csv)
  finish(reason, extra = {}) {
    if (!this.active) return null;
    const { participantId, tutorial, startedAt, startedClock, counts, checks, stepOutcomes } = this.current;
    this.current = null;
    const summary = {
      participant_id: participantId,
      tutorial_title: tutorial.source.title,
      elapsed_seconds: ((performance.now() - startedClock) / 1000).toFixed(3),
      end_reason: reason,
      total_button_presses: Object.values(counts).reduce((total, count) => total + count, 0),
    };
    for (const action of MANUAL_ACTIONS) {
      summary[`${action}_count`] = counts[action];
    }
    Object.assign(summary, extra.summary);
    const stepResults = tutorial.steps.map(({ index, title }) => ({
      step: index,
      step_title: title,
      result: "not_evaluated",
      reason: "",
      ...stepOutcomes.get(index),
    }));
    const extraFiles = [...(extra.files || [])];
    if (stepResults.length) extraFiles.push({ name: "step_results.csv", rows: stepResults });
    return { startedAt, summary, checks, extraFiles };
  }
}

function csvCell(value) {
  const text = String(value ?? "");
  // Participant IDs and tutorial titles are untrusted when opened in a spreadsheet.
  const safe = /^[\s\uFEFF]*[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function csv(rows) {
  const columns = Object.keys(rows[0]);
  const lines = rows.map((row) => columns.map((name) => csvCell(row[name])).join(","));
  return `\uFEFF${[columns.join(","), ...lines].join("\r\n")}\r\n`;
}

function exportBlob(report) {
  const summary = csv([report.summary]);
  const extra = (report.extraFiles || []).map((file) => ({ name: file.name, bytes: new TextEncoder().encode(csv(file.rows)) }));
  // Already-encoded files such as the screen recording (screen-recorder.js) go into the ZIP as they are.
  extra.push(...(report.binaryFiles || []));
  if (!report.checks.length && extra.length) {
    return studyZip([{ name: "session.csv", bytes: new TextEncoder().encode(summary) }, ...extra]);
  }
  if (!report.checks.length) {
    return new Blob([summary], { type: "text/csv;charset=utf-8" });
  }

  const photos = [];
  const checks = report.checks.map((request, index) => {
    const name = `photos/check-${String(index + 1).padStart(4, "0")}.jpg`;
    const base64 = request.image.slice(request.image.indexOf(",") + 1);
    photos.push({ name, bytes: Uint8Array.from(atob(base64), (character) => character.charCodeAt(0)) });
    return {
      check_number: index + 1,
      photo: name,
      requested_at: request.requestedAt,
      responded_at: request.respondedAt,
      step: request.stepIndex,
      step_title: request.stepTitle,
      status: request.status,
      ai_result: request.result?.phase,
      confidence: request.result?.confidence,
      response_ms: request.elapsedMs,
      mock: request.result?.mock,
      error: request.error,
    };
  });
  const encoder = new TextEncoder();
  return studyZip([
    { name: "session.csv", bytes: encoder.encode(summary) },
    { name: "checks.csv", bytes: encoder.encode(csv(checks)) },
    ...extra,
    ...photos,
  ]);
}

function download(report) {
  const url = URL.createObjectURL(exportBlob(report));
  const link = document.createElement("a");
  link.href = url;
  const extension = report.checks.length || report.extraFiles?.length || report.binaryFiles?.length ? "zip" : "csv";
  link.download = `followsync-study-${report.startedAt.replace(/[:.]/g, "-")}.${extension}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadStudyReport(report) {
  const pending = report.checks.filter((request) => request.status === "pending");
  if (pending.length) {
    let deadline;
    await Promise.race([
      Promise.all(pending.map((request) => request.settled)),
      // Export even if the browser never receives the outcome of a request.
      new Promise((resolve) => { deadline = setTimeout(resolve, 16000); }),
    ]).finally(() => clearTimeout(deadline));
  }
  download(report);
}
