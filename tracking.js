export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
];

const SIDES = ['left', 'right'];
const HAND_LOSS_MS = 160;
const FRAME_INTERVAL_MS = 1000 / 32;
const WASM_PATH = new URL('./vendor/wasm', import.meta.url).href;
const MODEL_PATH = new URL('./vendor/hand_landmarker.task', import.meta.url).href;

function gestureValue(side, points, aspectRatio) {
  const distance = (a, b) => Math.hypot(
    (points[a].x - points[b].x) * aspectRatio,
    points[a].y - points[b].y,
  );
  const palmSize = Math.max(distance(0, 9), distance(5, 17), 0.001);
  const thumbSpread = distance(4, 8) / palmSize;
  const open = Math.max(0, Math.min(1, (thumbSpread - 0.16) / 0.84));
  const normalized = open * open * (3 - 2 * open);
  return side === 'left' ? normalized : 1 - normalized;
}

function smoothHand(previous, points, value, time) {
  if (!previous || time - previous.seenAt > HAND_LOSS_MS) {
    return { points, value, seenAt: time };
  }

  const elapsed = time - previous.seenAt;
  const pointWeight = 1 - Math.exp(-elapsed / 23);
  const valueWeight = 1 - Math.exp(-elapsed / 60);
  return {
    points: points.map((point, index) => {
      const old = previous.points[index];
      return {
        x: old.x + (point.x - old.x) * pointWeight,
        y: old.y + (point.y - old.y) * pointWeight,
        z: old.z + (point.z - old.z) * pointWeight,
      };
    }),
    value: previous.value + (value - previous.value) * valueWeight,
    seenAt: time,
  };
}

export class HandTracker {
  #session = 0;
  #stream = null;
  #landmarker = null;
  #frame = null;
  #hands = { left: null, right: null };

  constructor(videoElement, onFrame) {
    this.video = videoElement;
    this.onFrame = onFrame;
  }

  async start() {
    this.stop();
    const session = this.#session;

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera access requires HTTPS or localhost.');
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: false,
      });

      if (session !== this.#session) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      this.#stream = stream;
      this.video.muted = true;
      this.video.playsInline = true;
      this.video.srcObject = stream;
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (session === this.#session) this.stop();
      }, { once: true });

      await this.video.play();
      if (session !== this.#session) return;

      const { FilesetResolver, HandLandmarker } = await import('./vendor/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(WASM_PATH);
      if (session !== this.#session) return;

      const landmarker = await HandLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: MODEL_PATH },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.55,
        minTrackingConfidence: 0.55,
      });

      if (session !== this.#session) {
        landmarker.close();
        return;
      }

      this.#landmarker = landmarker;
      this.#trackFrames(session);
    } catch (error) {
      if (session !== this.#session) return;
      this.stop();
      throw error;
    }
  }

  stop() {
    this.#session += 1;
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    this.#frame = null;
    this.#stream?.getTracks().forEach((track) => track.stop());
    this.#stream = null;
    this.video.pause();
    this.video.srcObject = null;
    this.#landmarker?.close();
    this.#landmarker = null;
    this.#hands = { left: null, right: null };
    this.onFrame(this.#hands);
  }

  #trackFrames(session) {
    let lastVideoTime = -1;
    let lastFrameAt = -Infinity;

    const tick = (time) => {
      if (session !== this.#session) return;
      this.#frame = requestAnimationFrame(tick);

      if (this.video.readyState < 2 || this.video.currentTime === lastVideoTime) {
        if (time - lastFrameAt > HAND_LOSS_MS && (this.#hands.left || this.#hands.right)) {
          this.#publishHands(null, time);
        }
        return;
      }

      if (time - lastFrameAt < FRAME_INTERVAL_MS) return;
      lastVideoTime = this.video.currentTime;
      lastFrameAt = time;

      let result;
      try {
        result = this.#landmarker.detectForVideo(this.video, time);
      } catch {
        // A missing camera frame can recover on the next iteration.
      }
      this.#publishHands(result, time);
    };

    this.#frame = requestAnimationFrame(tick);
  }

  #publishHands(result, time) {
    const candidates = {};
    const aspectRatio = this.video.videoWidth / this.video.videoHeight;

    result?.landmarks.forEach((points, index) => {
      const category = result.handedness[index]?.[0];
      if (!category || points.length !== 21) return;

      const side = category.categoryName.toLowerCase();
      if (!SIDES.includes(side)) return;
      const existing = candidates[side];
      if (!existing || category.score > existing.score) {
        candidates[side] = { points, score: category.score };
      }
    });

    const next = { left: null, right: null };
    for (const side of SIDES) {
      const previous = this.#hands[side];
      const candidate = candidates[side];

      if (candidate) {
        next[side] = smoothHand(
          previous,
          candidate.points,
          gestureValue(side, candidate.points, aspectRatio),
          time,
        );
      } else if (previous && time - previous.seenAt < HAND_LOSS_MS) {
        next[side] = previous;
      }
    }

    this.#hands = next;
    this.onFrame(next);
  }
}
