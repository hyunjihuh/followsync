// Wiring: connects player, camera, sync engine and UI.

import { api } from './api.js';
import { Player } from './player.js';
import { Camera } from './camera.js';
import { Sync } from './sync.js';
import * as ui from './ui.js';

const $ = id => document.getElementById(id);
const player = new Player('player');
const camera = new Camera($('cam'));
const sync = new Sync(player, camera, { gap: 2.5, need: 2 });

let tutorial = null;
const controls = ['start', 'back', 'replay', 'next'];
const enable = on => controls.forEach(id => ($(id).disabled = !on));

sync
  .on('step', ({ index }) => ui.renderSteps(tutorial, index, i => sync.goTo(i)))
  .on('check', ui.addLog)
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
$('auto').onchange = e => (sync.opts.auto = e.target.checked);

$('camOn').onclick = async () => {
  try {
    await camera.start($('camSel').value || undefined);
    const cams = await Camera.list();
    $('camSel').innerHTML = cams.map(c => `<option value="${c.deviceId}">${c.label || 'Camera'}</option>`).join('');
  } catch (e) {
    ui.setStatus('error', 'Camera: ' + e.message);
  }
};
$('camSel').onchange = () => camera.start($('camSel').value);

api.health().then(ui.setMode).catch(() => {});
$('url').value = 'https://www.youtube.com/watch?v=b29eyGD81LQ';
