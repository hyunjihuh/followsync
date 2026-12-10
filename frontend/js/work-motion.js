const MEDIAPIPE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21';
const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const WRIST_AND_FINGERTIPS = [0, 4, 8, 12, 16, 20];
const MAX_FRAME_GAP_MS = 500;
const PAUSE_CONFIRM_MS = 250;
const MOTION_WIDTH = 48;
const MOTION_HEIGHT = 36;
// Share of the frame a fingertip may move and still count as paused (developer panel).
let handMoveLimit = 0.024;
export function setHandMoveLimit(value) {
  handMoveLimit = value;
}

async function createHandLandmarker() {
  const { FilesetResolver, HandLandmarker } = await import(`${MEDIAPIPE}/vision_bundle.mjs`);
  const vision = await FilesetResolver.forVisionTasks(`${MEDIAPIPE}/wasm`);
  return HandLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetPath: HAND_MODEL, delegate: 'CPU' },
    runningMode: 'VIDEO',
    numHands: 2,
  });
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function handsMoved(before, after) {
  if (before.length !== after.length) return true;
  if (after.length === 2) {
    const sameOrder = distance(before[0][0], after[0][0]) + distance(before[1][0], after[1][0]);
    const swapped = distance(before[0][0], after[1][0]) + distance(before[1][0], after[0][0]);
    if (swapped < sameOrder) after = [after[1], after[0]];
  }
  return after.some((hand, index) => WRIST_AND_FINGERTIPS.some(
    point => distance(hand[point], before[index][point]) > handMoveLimit,
  ));
}

function workspaceMoved(before, after) {
  let exposureChange = 0;
  for (let i = 0; i < after.length; i += 4) {
    exposureChange += after[i] - before[i] + after[i + 1] - before[i + 1] + after[i + 2] - before[i + 2];
  }
  const pixels = after.length / 4;
  const lightingOffset = exposureChange / (pixels * 3);

  let changed = 0;
  for (let i = 0; i < after.length; i += 4) {
    const difference = Math.abs(after[i] - before[i] - lightingOffset)
      + Math.abs(after[i + 1] - before[i + 1] - lightingOffset)
      + Math.abs(after[i + 2] - before[i + 2] - lightingOffset);
    if (difference > 60) changed++;
  }
  return changed / pixels >= 0.015;
}

export class WorkMotion {
  constructor(camera) {
    this.camera = camera;
    this.frame = document.createElement('canvas');
    const preview = document.createElement('canvas');
    preview.width = MOTION_WIDTH;
    preview.height = MOTION_HEIGHT;
    this.preview = preview.getContext('2d', { willReadFrequently: true });
    this.reset();
  }

  reset() {
    this.failed = false;
    this.previous = null;
    this.motionReference = null;
    this.hasMoved = false;
    this.pauseSince = null;
    this.state = 'waiting';
  }

  _load() {
    this.loading ??= createHandLandmarker().then(landmarker => {
      this.landmarker = landmarker;
    }).catch(error => {
      console.warn('Could not load hand tracking', error);
      this.failed = true;
    }).finally(() => {
      this.loading = null;
    });
  }

  sample(now = performance.now()) {
    if (this.failed) return 'unavailable';
    if (!this.landmarker) {
      this._load();
      return 'loading';
    }

    const frameTime = this.camera.frameTime;
    if (this.previous && now - this.previous.at > MAX_FRAME_GAP_MS) this.reset();
    if (this.previous?.frameTime === frameTime) return this.state;
    if (!this.camera.drawFrame(this.frame, 320)) {
      this.reset();
      return 'waiting';
    }

    let hands;
    try {
      hands = this.landmarker.detectForVideo(this.frame, now).landmarks;
    } catch (error) {
      console.warn('Could not track hands', error);
      this.landmarker.close();
      this.landmarker = null;
      this.failed = true;
      return 'unavailable';
    }
    this.preview.drawImage(this.frame, 0, 0, MOTION_WIDTH, MOTION_HEIGHT);
    const pixels = this.preview.getImageData(0, 0, MOTION_WIDTH, MOTION_HEIGHT).data;
    this.previous = { frameTime, at: now };
    if (!this.motionReference) this.motionReference = { hands, pixels };

    // Compare with the last movement so gradual changes can accumulate across frames.
    const reference = this.motionReference;
    const moved = handsMoved(reference.hands, hands) || workspaceMoved(reference.pixels, pixels);
    if (moved) {
      this.motionReference = { hands, pixels };
      this.hasMoved = true;
    }
    if (moved && hands.length > 0) {
      this.pauseSince = null;
      this.state = 'working';
    } else if (this.hasMoved) {
      this.pauseSince ??= now;
      if (now - this.pauseSince >= PAUSE_CONFIRM_MS) this.state = 'paused';
    }
    return this.state;
  }
}
