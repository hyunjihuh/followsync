// Thin client for the backend. Shapes match backend/schemas.py (see docs/data-contract.md).

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || res.statusText);
  return data;
}

export const api = {
  health: () => fetch("/api/health").then((r) => r.json()),
  /** @returns {Promise<Tutorial>} */
  analyze: (url, force = false) => post("/api/analyze", { url, force }),
  /** Read existing analysis only; never starts an AI request. */
  tutorial: async (videoId) => {
    const response = await fetch(
      `/api/tutorials/${encodeURIComponent(videoId)}`,
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Could not load the saved tutorial.");
    return response.json();
  },
  /** Stage of a running analysis: { stage: 'download'|'frames'|'segment'|'refine'|'done'|'error'|'idle', detail } */
  analyzeStatus: (videoId) =>
    fetch(`/api/analyze/status/${videoId}`).then((r) => r.json()),
  /** @returns {Promise<CheckResult>} */
  check: (tutorialId, stepIndex, image, { mirrorOk = true } = {}) =>
    post(`/api/check?include_explanation=false&mirror_ok=${mirrorOk}`, {
      tutorial_id: tutorialId,
      step_index: stepIndex,
      image,
    }),
};
