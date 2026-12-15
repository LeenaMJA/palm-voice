import { HAND_CONNECTIONS } from './tracking.js';

const SIDES = ['left', 'right'];
const PALETTE = {
  left: '#c9f68d',
  right: '#c5adff',
};
const TIPS = new Set([4, 8, 12, 16, 20]);
const PALM_EDGE = [1, 5, 9, 13, 17];
const OPEN_HAND = [
  [-13, 91],
  [12, 59], [33, 47], [52, 34], [69, 20],
  [26, 20], [42, -10], [51, -36], [56, -58],
  [8, 12], [12, -27], [11, -58], [7, -82],
  [-11, 15], [-19, -23], [-26, -49], [-33, -69],
  [-31, 24], [-46, -4], [-57, -27], [-66, -45],
];
const PINCHED_THUMB_AND_INDEX = [
  [12, 59], [34, 49], [51, 29], [63, 11],
  [26, 20], [40, -7], [57, -5], [61, 8],
];

function prepareCanvas(canvas) {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return null;

  const ratio = window.devicePixelRatio || 1;
  const pixelWidth = Math.max(1, Math.round(width * ratio));
  const pixelHeight = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;

  const context = canvas.getContext('2d');
  if (!context) return null;
  context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
  context.clearRect(0, 0, width, height);
  return { context, width, height };
}

function strokeLine(context, start, end) {
  context.moveTo(start.x, start.y);
  context.lineTo(end.x, end.y);
}

function ring(context, radius, start = 0, end = Math.PI * 2) {
  context.beginPath();
  context.arc(0, 0, radius, start, end);
  context.stroke();
}

function drawReticle(context, color, amount) {
  const start = Math.PI * 0.68;
  const range = Math.PI * 1.64;
  context.strokeStyle = color;
  const opacity = context.globalAlpha;

  context.globalAlpha = opacity * 0.11;
  context.lineWidth = 0.7;
  context.setLineDash([2, 4]);
  ring(context, 91);
  context.setLineDash([]);
  ring(context, 80);

  context.globalAlpha = opacity * 0.2;
  context.beginPath();
  for (let index = 0; index <= 16; index++) {
    const angle = start + range * index / 16;
    const inner = index % 4 === 0 ? 101 : 103;
    context.moveTo(Math.cos(angle) * inner, Math.sin(angle) * inner);
    context.lineTo(Math.cos(angle) * 107, Math.sin(angle) * 107);
  }
  context.stroke();

  if (amount > 0) {
    context.globalAlpha = opacity * 0.69;
    context.lineWidth = 2;
    context.lineCap = 'round';
    ring(context, 98, start, start + range * amount);
  }
  context.globalAlpha = opacity;
}

function drawPinchGuide(context, thumb, index, color, isLive) {
  const length = Math.hypot(index.x - thumb.x, index.y - thumb.y);
  if (length < 4) return;
  const offset = isLive ? 5 : 4;
  const dx = (index.y - thumb.y) / length * offset;
  const dy = (thumb.x - index.x) / length * offset;
  const opacity = context.globalAlpha;

  context.strokeStyle = color;
  context.globalAlpha = opacity * 0.68;
  context.lineWidth = isLive ? 1.3 : 0.95;
  context.setLineDash([3, 3]);
  context.beginPath();
  strokeLine(context, thumb, index);
  context.stroke();
  context.setLineDash([]);

  context.beginPath();
  for (const point of [thumb, index]) {
    context.moveTo(point.x - dx, point.y - dy);
    context.lineTo(point.x + dx, point.y + dy);
  }
  context.stroke();
  context.globalAlpha = opacity;
}

function drawSkeleton(context, points, color, isLive) {
  const opacity = context.globalAlpha;
  context.lineCap = 'round';
  context.lineJoin = 'round';

  context.fillStyle = color;
  context.globalAlpha = opacity * (isLive ? 0.12 : 0.075);
  context.beginPath();
  context.moveTo(points[0].x, points[0].y);
  for (const index of PALM_EDGE) context.lineTo(points[index].x, points[index].y);
  context.closePath();
  context.fill();

  context.beginPath();
  for (const [from, to] of HAND_CONNECTIONS) strokeLine(context, points[from], points[to]);
  context.strokeStyle = isLive ? '#171620' : color;
  context.globalAlpha = opacity * (isLive ? 0.64 : 0.13);
  context.lineWidth = isLive ? 6 : 7;
  context.stroke();
  context.strokeStyle = color;
  context.globalAlpha = opacity * 0.91;
  context.lineWidth = isLive ? 2.4 : 1.65;
  context.stroke();

  drawPinchGuide(context, points[4], points[8], color, isLive);

  points.forEach((point, index) => {
    const isTip = TIPS.has(index);
    context.fillStyle = '#191721';
    context.strokeStyle = color;
    context.globalAlpha = opacity * 0.98;
    context.lineWidth = isLive ? 1.5 : 1.15;
    context.beginPath();
    const radius = isTip ? 4.15 : 2.7;
    context.arc(point.x, point.y, radius * (isLive ? 1.15 : 1), 0, Math.PI * 2);
    context.fill();
    context.stroke();
    if (isTip) {
      context.fillStyle = color;
      context.beginPath();
      context.arc(point.x, point.y, isLive ? 2.1 : 1.65, 0, Math.PI * 2);
      context.fill();
    }
  });

  context.globalAlpha = opacity;
}

function drawIllustration(context, width, height, side, value, opacity, phase) {
  const isLeft = side === 'left';
  const color = PALETTE[side];
  const scale = Math.min(width / 445, Math.max(0, height - 66) / 212, 1.55);
  const pinch = isLeft ? 1 - value : value;
  const points = OPEN_HAND.map(([x, y], index) => {
    const closed = PINCHED_THUMB_AND_INDEX[index - 1];
    if (!closed) return { x, y };
    return {
      x: x + (closed[0] - x) * pinch,
      y: y + (closed[1] - y) * pinch,
    };
  });

  context.save();
  context.globalAlpha = opacity;
  context.translate(width * (isLeft ? 0.25 : 0.75), (height - 56) / 2 + 3);
  context.scale(scale, scale);
  drawReticle(context, color, value);

  context.translate(0, Math.sin(phase) * 2.5);
  context.rotate(Math.sin(phase * 0.7) * 0.018);
  if (!isLeft) context.scale(-1, 1);
  drawSkeleton(context, points, color, false);
  context.restore();
}

function drawTrackedHands(context, width, height, camera, hands) {
  const scale = Math.min(width / camera.videoWidth, height / camera.videoHeight);
  const videoWidth = camera.videoWidth * scale;
  const videoHeight = camera.videoHeight * scale;
  const left = (width - videoWidth) / 2;
  const top = (height - videoHeight) / 2;

  context.save();
  context.beginPath();
  context.rect(left, top, videoWidth, videoHeight);
  context.clip();
  for (const side of SIDES) {
    const landmarks = hands?.[side]?.points;
    if (landmarks?.length !== 21) continue;
    const points = landmarks.map(({ x, y }) => ({
      x: left + (1 - x) * videoWidth,
      y: top + y * videoHeight,
    }));
    drawSkeleton(context, points, PALETTE[side], true);
  }
  context.restore();
}

export function drawHands(canvas, { mode, active, camera, hands, harmony = 0, tremolo = 0, now = 0 }) {
  const surface = prepareCanvas(canvas);
  if (!surface) return;
  const { context, width, height } = surface;
  if (mode === 'live' && camera?.videoWidth && camera.videoHeight) {
    drawTrackedHands(context, width, height, camera, hands);
    return;
  }

  const opacity = mode === 'live' ? 0.45 : 1;
  const phase = active ? now * 0.002 : 0;
  drawIllustration(context, width, height, 'left', Math.max(0, Math.min(1, harmony)), opacity, phase);
  drawIllustration(context, width, height, 'right', Math.max(0, Math.min(1, tremolo)), opacity, -phase);
}

export function drawWaveform(canvas, waveform) {
  const surface = prepareCanvas(canvas);
  if (!surface) return;
  const { context, width, height } = surface;
  const middle = height / 2;
  const active = waveform?.length > 1 && waveform.some((sample) => Math.abs(sample) > 0.004);

  context.lineWidth = 1;
  context.strokeStyle = '#302a3d';
  context.beginPath();
  for (let x = 12; x < width; x += 22) {
    context.moveTo(x, 7);
    context.lineTo(x, height - 7);
  }
  context.stroke();

  context.strokeStyle = active ? '#42384f' : '#514663';
  context.setLineDash([2, 4]);
  context.beginPath();
  context.moveTo(0, middle);
  context.lineTo(width, middle);
  context.stroke();
  context.setLineDash([]);
  if (!active) return;

  const color = context.createLinearGradient(0, 0, width, 0);
  color.addColorStop(0, '#c5adff');
  color.addColorStop(0.5, '#e0cdff');
  color.addColorStop(1, '#c9f68d');
  context.strokeStyle = color;
  context.lineWidth = 1.5;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.beginPath();
  waveform.forEach((sample, index) => {
    const x = index * width / (waveform.length - 1);
    const amplitude = Math.max(-1, Math.min(1, sample * 2));
    const y = middle - amplitude * height * 0.43;
    if (index === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  });
  context.stroke();
}
