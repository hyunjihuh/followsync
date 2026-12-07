// Rendering only. 인터랙션 담당이 자유롭게 바꿔도 됩니다,
// as long as main.js can still call these functions.

const $ = id => document.getElementById(id);
const fmt = t => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderSteps(tutorial, cur, onPick) {
  const el = $('steps');
  el.innerHTML = (tutorial?.steps || []).map((s, i) => `
    <li class="${i === cur ? 'on' : ''} ${i < cur ? 'done' : ''}" data-i="${i}">
      <span class="n">${i < cur ? '✓' : s.index}</span>
      <div><b>${esc(s.title)}</b><div class="goal">${esc(s.goal)}</div></div>
      <span class="mute">${fmt(s.start)}–${fmt(s.end)}</span>
    </li>`).join('');
  el.onclick = e => { const li = e.target.closest('li'); if (li) onPick(+li.dataset.i); };
}

export function renderCompletionReference(step) {
  const panel = $('completionReference');
  const image = $('completionReferenceImage');
  const status = $('completionReferenceStatus');
  const source = step?.ref_frames?.at(-1);

  panel.hidden = !step;
  $('completionReferenceStep').textContent = step ? `· Step ${step.index}` : '';
  image.alt = step ? `Step ${step.index} completed fold: ${step.title}` : '';
  if (source && image.getAttribute('src') === source) return;

  image.hidden = true;
  if (!source?.startsWith('/data/')) {
    image.removeAttribute('src');
    status.textContent = step ? 'No completion photo is available for this step.' : '';
    return;
  }

  status.textContent = 'Loading completion photo…';
  image.onload = () => {
    image.hidden = false;
    status.textContent = '';
  };
  image.onerror = () => {
    image.hidden = true;
    image.removeAttribute('src');
    status.textContent = 'Could not load the completion photo.';
  };
  image.src = source;
}

export function setStatus(state, text) {
  $('status').dataset.state = state;
  $('statusText').textContent = text;
}

const workLabels = {
  loading: 'Loading hand tracking…',
  waiting: 'Waiting for movement',
  working: 'Working',
  covered: 'Move your hands aside to check',
  paused: 'Paused',
  unavailable: 'Hand tracking unavailable · use Next to continue',
};

export function setWorkStatus(state) {
  const element = $('workStatus');
  element.dataset.state = state;
  element.textContent = workLabels[state] ?? '';
  element.hidden = state === 'idle';
}

const rows = [];
const phaseLabel = { folding: 'folding', completed: 'complete', uncertain: 'uncertain' };
export function addLog({ result, step }) {
  rows.unshift({ t: new Date().toLocaleTimeString(), step: step.index, result });
  const n = rows.length, avg = Math.round(rows.reduce((a, r) => a + (r.result.latency_ms || 0), 0) / n);
  $('stat').textContent = `${n} checks · avg ${avg} ms`;
  renderLog();
}

export function updateCheckExplanation({ result, reason }) {
  const row = rows.find(r => r.result === result);
  if (!row) return;
  row.result = { ...result, explanation_pending: false, failure_reason: reason ?? '상세 설명을 받지 못했어요.' };
  renderLog();
}

function renderLog() {
  $('log').innerHTML = rows.slice(0, 80).map(({ t, step, result: r }) => {
    const detail = r.explanation_pending ? '설명 불러오는 중…' : (r.failure_reason ?? r.reason);
    return `<div class="${r.completed ? 'ok' : 'no'}">${t} · step ${step} · ${phaseLabel[r.phase]} (${r.confidence.toFixed(2)}) ${esc(detail)} · ${r.latency_ms} ms</div>`;
  }).join('');
}

export function setMode(health) {
  $('mode').textContent = health.mock ? 'mock mode' : health.check_model;
}
