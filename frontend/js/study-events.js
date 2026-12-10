// Session timeline for the user study (현지, 12/11).
// Kept apart from study-session.js (유노): that file still counts only the user's own presses.
// This file adds the mode (Visual / Manual) and a timeline of manual presses and of things the
// system did on its own (loops, slowdown, move-on notice, auto advance), saved as events.csv.

const AUTO_TYPES = ["auto_loop", "auto_slowdown", "tricky_slowdown", "move_on_notice", "auto_advance"];

export class StudyEvents {
  constructor() {
    this.current = null;
  }

  start(mode) {
    this.current = { mode, modeNow: mode, startedClock: performance.now(), rows: [] };
  }

  manual(type, step = "") {
    this.add("manual", type, step);
  }

  auto(type, step = "", detail = "") {
    this.add("auto", type, step, detail);
  }

  setMode(mode) {
    if (!this.current || mode === this.current.modeNow) return;
    this.current.modeNow = mode;
    this.add("auto", "mode_change", "", mode);
  }

  add(source, type, step = "", detail = "") {
    if (!this.current) return;
    this.current.rows.push({
      seconds: ((performance.now() - this.current.startedClock) / 1000).toFixed(2),
      at: new Date().toISOString(),
      source,
      type,
      step,
      detail,
    });
  }

  // Extra summary columns and files for study-session.js to add to the report.
  finish() {
    if (!this.current) return {};
    const { mode, modeNow, rows } = this.current;
    this.current = null;
    const summary = { mode, mode_at_end: modeNow };
    for (const type of AUTO_TYPES) summary[`${type}_count`] = rows.filter((row) => row.type === type).length;
    return { summary, files: rows.length ? [{ name: "events.csv", rows }] : [] };
  }
}
