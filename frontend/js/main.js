// Wiring: connects player, camera, sync engine and UI.

import { api } from './api.js';
import { Player } from './player.js';
import { Camera } from './camera.js';
import { bindMatCalibration } from './calibration.js';
import { Sync } from './sync.js';
import * as ui from './ui.js';

const $ = id => document.getElementById(id);
const player = new Player('player');
const camera = new Camera($('cam'));
const sync = new Sync(player, camera);
const matCalibration = bindMatCalibration(camera, () => sync.resetChecks());

let tutorial = null;
const controls = ['start', 'back', 'replay', 'next'];
const enable = on => controls.forEach(id => ($(id).disabled = !on));

sync
  .on('step', ({ index, step }) => {
    ui.renderSteps(tutorial, index, i => sync.goTo(i));
    ui.renderCompletionReference(step);
  })
  .on('check', ui.addLog)
  .on('explanation', ui.updateCheckExplanation)
  .on('motion', ui.setWorkStatus)
  .on('status', ({ state, text }) => {
    ui.setStatus(state, text);
    $('start').textContent = sync.running ? 'Stop' : 'Start';
  });

$('analyze').onclick = async () => {
  const url = $('url').value.trim();
  if (!url) return;
  ui.setStatus('checking', 'Analyzing video…');
  // Show which stage the backend is in while the (30 s or so) analysis runs.
  const vid = (url.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{11})/) || [])[1];
  const poll = vid && setInterval(async () => {
    const p = await api.analyzeStatus(vid).catch(() => null);
    if (p && p.detail && !['done', 'idle', 'error'].includes(p.stage)) ui.setStatus('checking', p.detail + '…');
  }, 1000);
  try {
    tutorial = await api.analyze(url);
    sync.setTutorial(tutorial);
    ui.setStatus('idle', `${tutorial.steps.length} steps ready${tutorial.created_by === 'sample' ? ' (sample steps)' : ''}`);
    await player.load(tutorial.source.video_id);
    enable(true);
  } catch (e) {
    ui.setStatus('error', e.message);
  } finally {
    clearInterval(poll);
  }
};

$('start').onclick = () => (sync.running ? sync.stop() : sync.start());
$('back').onclick = () => sync.back();
$('replay').onclick = () => sync.replay();
$('next').onclick = () => sync.next();
$('auto').onchange = e => sync.setAuto(e.target.checked);

async function startCamera() {
  const button = $('camOn');
  const select = $('camSel');
  button.disabled = select.disabled = true;
  matCalibration.cancel();
  sync.resetChecks();
  try {
    await camera.start(select.value || undefined);
    const cams = await Camera.list();
    const activeId = camera.deviceId;
    select.replaceChildren(...cams.map(c => new Option(c.label || 'Camera', c.deviceId)));
    if (cams.some(c => c.deviceId === activeId)) select.value = activeId;
  } catch (e) {
    ui.setStatus('error', 'Camera: ' + e.message);
  } finally {
    matCalibration.restore();
    button.disabled = select.disabled = false;
  }
}
$('camOn').onclick = startCamera;
$('camSel').onchange = startCamera;

api.health().then(ui.setMode).catch(() => {});
$('url').value = 'https://www.youtube.com/watch?v=Vlb2udqPx-M';
