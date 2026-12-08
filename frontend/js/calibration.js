const CORNERS = ['top left', 'top right', 'bottom right', 'bottom left'];
const STORAGE_PREFIX = 'followsync.matCalibration.';

export function bindMatCalibration(camera, onChange) {
  const $ = id => document.getElementById(id);
  const open = $('calibrateMat');
  const clear = $('clearMatCalibration');
  const panel = $('matCalibration');
  const preview = $('matCalibrationFrame');
  const status = $('matCalibrationStatus');
  const instructions = $('matCalibrationInstructions');
  const matWidth = $('matWidth');
  const matHeight = $('matHeight');
  const undo = $('undoMatCorner');
  const save = $('saveMatCalibration');
  const frozen = document.createElement('canvas');
  let corners = [];
  let frameAspect = 0;

  function refresh() {
    open.disabled = camera.calibrating || !camera.on || !camera.frameAspect;
    clear.hidden = camera.calibrating || !camera.calibration;
    status.textContent = camera.hasCalibration ? 'Mat calibration active.' : camera.calibration
      ? 'Camera framing changed. Calibrate the mat again.' : '';
  }

  function drawSelection() {
    const ctx = preview.getContext('2d');
    const { width, height } = preview;
    ctx.drawImage(frozen, 0, 0);
    const radius = width * 0.015;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#2e7d6b';
    ctx.lineWidth = radius * 0.3;
    ctx.beginPath();
    corners.forEach(([x, y], index) => {
      if (index === 0) ctx.moveTo(x * width, y * height);
      else ctx.lineTo(x * width, y * height);
    });
    if (corners.length === 4) ctx.closePath();
    ctx.stroke();
    corners.forEach(([x, y], index) => {
      ctx.beginPath();
      ctx.arc(x * width, y * height, radius, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#1b2a25';
      ctx.font = `bold ${radius}px system-ui`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(index + 1), x * width, y * height);
    });

    undo.disabled = corners.length === 0;
    save.disabled = corners.length !== 4;
    instructions.textContent = save.disabled ? `Click the mat’s ${CORNERS[corners.length]} corner.`
      : 'Check the mat width and height, then save.';
  }

  function cancel() {
    if (!camera.calibrating) return;
    camera.calibrating = false;
    preview.hidden = panel.hidden = true;
    camera.setLiveVisible(true);
    refresh();
    onChange();
  }

  function remember(calibration) {
    if (!camera.deviceId) return;
    try {
      if (calibration) localStorage.setItem(STORAGE_PREFIX + camera.deviceId, JSON.stringify(calibration));
      else localStorage.removeItem(STORAGE_PREFIX + camera.deviceId);
    } catch {
      // The current session still uses the calibration if browser storage is unavailable.
    }
  }

  function restore() {
    matWidth.value = matHeight.value = '1';
    try {
      const stored = camera.deviceId && JSON.parse(localStorage.getItem(STORAGE_PREFIX + camera.deviceId));
      if (stored) {
        camera.setCalibration(stored);
        matWidth.value = stored.matWidth;
        matHeight.value = stored.matHeight;
      }
    } catch {
      camera.setCalibration(null);
    }
    refresh();
  }

  open.onclick = () => {
    if (!camera.drawFrame(frozen, 960)) {
      status.textContent = 'Wait for the camera image, then try again.';
      return;
    }
    frameAspect = camera.frameAspect;
    corners = [];
    camera.calibrating = true;
    camera.setLiveVisible(false);
    preview.width = frozen.width;
    preview.height = frozen.height;
    preview.hidden = panel.hidden = false;
    drawSelection();
    refresh();
    onChange();
  };

  preview.onclick = event => {
    if (!camera.calibrating || corners.length === 4) return;
    const bounds = preview.getBoundingClientRect();
    corners.push([(event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height]);
    drawSelection();
  };

  undo.onclick = () => {
    corners.pop();
    drawSelection();
  };

  save.onclick = () => {
    const width = matWidth.valueAsNumber;
    const height = matHeight.valueAsNumber;
    if (![width, height].every(value => Number.isFinite(value) && value > 0)) {
      instructions.textContent = 'Enter a positive mat width and height in the same unit.';
      return;
    }
    const value = { corners, frameAspect, matAspect: width / height, matWidth: width, matHeight: height };
    try {
      camera.setCalibration(value);
    } catch (error) {
      instructions.textContent = error.message;
      return;
    }
    remember(value);
    cancel();
  };

  clear.onclick = () => {
    camera.setCalibration(null);
    remember(null);
    refresh();
    onChange();
  };

  $('cancelMatCalibration').onclick = cancel;
  camera.video.addEventListener('resize', () => {
    if (camera.calibrating && camera.frameAspect !== frameAspect) cancel();
    refresh();
  });
  return { cancel, restore };
}
