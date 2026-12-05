// Thin client for the backend. Shapes match backend/schemas.py (see docs/data-contract.md).

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || res.statusText);
  return data;
}

export const api = {
  health: () => fetch('/api/health').then(r => r.json()),
  /** @returns {Promise<Tutorial>} */
  analyze: (url, force = false) => post('/api/analyze', { url, force }),
  /** @returns {Promise<CheckResult>} */
  check: (tutorialId, stepIndex, image) =>
    post('/api/check', { tutorial_id: tutorialId, step_index: stepIndex, image }),
};
