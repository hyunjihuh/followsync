import { openCameraSocket } from './camera.js';

export function bindPhonePairing(camera, onState = () => {}) {
  const button = document.getElementById('phonePair');
  const panel = document.getElementById('phoneQr');
  const qr = document.getElementById('phoneQrImage');
  const copy = document.getElementById('phoneCopy');
  const status = document.getElementById('phoneStatus');
  let pairing = null;

  function end(message = '') {
    const previous = pairing;
    pairing = null;
    if (previous) {
      clearTimeout(previous.timer);
      if (previous.socket.readyState < WebSocket.CLOSING) previous.socket.close();
      if (previous.receiving) {
        camera.stop();
        onState(false);
      }
    }
    panel.hidden = true;
    qr.removeAttribute('src');
    button.textContent = 'Connect phone';
    status.textContent = message;
  }

  function waitForFrame(current, milliseconds, message) {
    clearTimeout(current.timer);
    current.timer = setTimeout(() => end(message), milliseconds);
  }

  button.onclick = () => {
    if (pairing) {
      end();
      return;
    }
    const loopback = /^(?:127\.|\[::1\]$|(?:.*\.)?localhost\.?$)/i.test(location.hostname);
    if (location.protocol !== 'https:' || loopback) {
      status.textContent = 'Open FollowSync at an HTTPS address your phone can reach, then try again.';
      return;
    }

    const socket = openCameraSocket('desktop');
    const current = { socket };
    pairing = current;
    button.textContent = 'Cancel pairing';
    status.textContent = 'Creating a pairing link…';
    waitForFrame(current, 10000, 'Could not create a pairing link. Try again.');

    socket.onmessage = async ({ data }) => {
      if (pairing !== current) return;
      if (typeof data === 'string') {
        const { url, qr: image, expiresIn } = JSON.parse(data);
        current.url = url;
        qr.src = `data:image/png;base64,${image}`;
        panel.hidden = false;
        status.textContent = 'Scan the QR code with your phone, then tap Start camera.';
        waitForFrame(current, expiresIn * 1000, 'This QR code expired. Choose Connect phone to get a new one.');
        return;
      }
      if (current.decoding) return;
      current.decoding = true;
      try {
        const frame = await createImageBitmap(data);
        try {
          if (pairing !== current) return;
          camera.showPhoneFrame(frame);
        } finally {
          frame.close();
        }
        if (!current.receiving) {
          current.receiving = true;
          onState(true);
          panel.hidden = true;
          qr.removeAttribute('src');
          button.textContent = 'Disconnect phone';
          status.textContent = 'Phone camera connected.';
        }
        waitForFrame(current, 8000, 'No frames received. Choose Connect phone to reconnect.');
      } catch {
        if (pairing === current) end('Could not display the phone camera. Reconnect to try again.');
      } finally {
        current.decoding = false;
      }
    };
    socket.onclose = ({ reason }) => {
      if (pairing === current) end(reason || 'Could not connect the phone camera. Try again.');
    };
  };

  copy.onclick = async () => {
    const current = pairing;
    try {
      await navigator.clipboard.writeText(current.url);
      if (pairing === current && !current.receiving) status.textContent = 'Pairing link copied.';
    } catch {
      if (pairing === current && !current.receiving) status.textContent = 'Scan the QR code with your phone to connect.';
    }
  };
  window.addEventListener('pagehide', () => end());
  return end;
}
