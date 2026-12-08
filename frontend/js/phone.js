import { Camera, openCameraSocket } from './camera.js';

const camera = new Camera(document.getElementById('phoneCamera'));
const button = document.getElementById('shareCamera');
const status = document.getElementById('shareStatus');
const FRAME_INTERVAL = 160;
let sharing = null;

function stop(message) {
  const previous = sharing;
  sharing = null;
  clearTimeout(previous?.timer);
  if (previous?.socket && previous.socket.readyState < WebSocket.CLOSING) previous.socket.close();
  camera.stop();
  button.textContent = 'Start camera';
  status.textContent = message;
}

async function sendFrame(current, track) {
  if (sharing !== current) return;
  try {
    if (!track.muted && current.socket.bufferedAmount < 128 * 1024) {
      const frame = await camera.captureBlob();
      if (frame && sharing === current && current.socket.readyState === WebSocket.OPEN) current.socket.send(frame);
    }
    if (sharing === current) current.timer = setTimeout(() => sendFrame(current, track), FRAME_INTERVAL);
  } catch {
    if (sharing === current) stop('Could not send camera frames. Scan a new QR code to reconnect.');
  }
}

button.onclick = async () => {
  if (sharing) {
    stop('Camera stopped. Scan a new QR code to reconnect.');
    return;
  }
  const token = location.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) {
    status.textContent = 'Scan the QR code shown in FollowSync to connect.';
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    status.textContent = 'Open the pairing link over HTTPS in your phone browser to allow camera access.';
    return;
  }
  const current = {};
  sharing = current;
  button.textContent = 'Stop camera';
  status.textContent = 'Waiting for camera permission…';
  try {
    const stream = await camera.start(undefined, {
      facingMode: { ideal: 'environment' },
      width: { ideal: 960 },
      height: { ideal: 720 },
    });
    if (!stream || sharing !== current) return;
    const [track] = stream.getVideoTracks();
    track.onended = () => {
      if (sharing === current) stop('Camera stopped. Scan a new QR code to reconnect.');
    };
    const socket = openCameraSocket('phone');
    current.socket = socket;
    status.textContent = 'Connecting to FollowSync…';
    current.timer = setTimeout(() => {
      stop('Could not connect to FollowSync. Scan a new QR code to reconnect.');
    }, 10000);
    socket.onopen = () => socket.send(token);
    socket.onmessage = ({ data }) => {
      if (sharing !== current || data !== 'ready') return;
      clearTimeout(current.timer);
      status.textContent = 'Camera shared with FollowSync. Keep this page open.';
      sendFrame(current, track);
    };
    socket.onclose = ({ reason }) => {
      if (sharing === current) stop(reason || 'Connection ended. Scan a new QR code to reconnect.');
    };
  } catch (error) {
    if (sharing === current) stop(`Could not start the camera. ${error.message}`);
  }
};

window.addEventListener('hashchange', () => stop('Point the rear camera at your work and keep this page open.'));
window.addEventListener('pagehide', () => stop('Camera stopped. Scan a new QR code to reconnect.'));
