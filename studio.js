import { AudioEngine } from './audio.js';
import { drawHands, drawWaveform } from './visuals.js';
import { getLayerBacking } from './backing.js';
import { LayerStudio } from './layers.js';

const byId = (id) => document.getElementById(id);
const audio = new AudioEngine();
const transport = byId('transport');
const cameraView = byId('camera');
const viewfinder = byId('viewfinder');
const systemStatus = document.querySelector('.system-status');
const modeButtons = [...document.querySelectorAll('[data-mode]')];
const inputButtons = [...document.querySelectorAll('[data-control]')];
const gestureView = byId('gesture-view');
const waveform = byId('waveform');
const mousePad = byId('mouse-pad');
const mouseHarmony = byId('mouse-harmony');
const mouseTremolo = byId('mouse-tremolo');
const mouseAnnouncement = byId('mouse-announcement');
const root = byId('root');
const scale = byId('scale');
const intervals = byId('intervals');
const customVoices = [byId('voice-one'), byId('voice-two')];
const mixControls = ['harmony', 'tremolo'];
const ranges = ['correction', ...mixControls, 'rate', 'volume'];
const inputs = Object.fromEntries(ranges.map((id) => [id, byId(id)]));
const outputs = Object.fromEntries(ranges.map((id) => [id, byId(id + '-value')]));
const sources = { harmony: byId('harmony-source'), tremolo: byId('tremolo-source') };
const handLabels = { harmony: 'Left hand', tremolo: 'Right hand' };
const meters = ['input', 'output'].map((name) => byId(name + '-meter'));
const automaticByInput = {
  hands: { harmony: true, tremolo: true },
  mouse: { harmony: true, tremolo: true },
};
const manualValues = { harmony: Number(inputs.harmony.value), tremolo: Number(inputs.tremolo.value) };
const messages = {
  demo: 'Demo uses a recorded vocal. Switch to Live to sing.',
  live: 'Use headphones for live monitoring. Control the effects with your hands, mouse, or sliders.',
};

let effectInput = 'hands';
let automatic = automaticByInput.hands;
let mode = 'demo';
let session = null;
let tracking = null;
let cameraOn = false;
let cameraStatus = '';
let cameraRequest = 0;
let hands = { left: null, right: null };
let demoStart = 0;
let parameterSignature = '';
let lastMeterTime = 0;
let stopping = false;
const layers = new LayerStudio(audio, () => mode === 'live' && Boolean(session && !session.pending), getLayerBacking);

for (const [index, voice] of customVoices.entries()) {
  voice.add(new Option('Off', 'off'));
  for (let semitone = -12; semitone <= 12; semitone++) {
    if (!semitone) continue;
    const sign = semitone > 0 ? '+' : '−';
    voice.add(new Option(sign + Math.abs(semitone) + ' st', String(semitone)));
  }
  voice.value = index === 0 ? '4' : '7';
}

function displayMessage(text, error = false) {
  const message = byId('message');
  message.textContent = text;
  message.dataset.error = String(error);
}

function renderTransport() {
  const loading = session?.pending;
  const active = Boolean(session);
  const inDemo = mode === 'demo';
  byId('transport-label').textContent = loading ? 'Cancel' : active ? 'Stop' : inDemo ? 'Play demo' : 'Start live';
  transport.dataset.active = String(active);
  systemStatus.dataset.running = String(active && !loading);
  byId('system-label').textContent = loading ? 'Starting audio' : active ? (inDemo ? 'Demo playing' : 'Live audio') : 'Studio ready';
  modeButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
  layers.sync();
  byId('feed-label').textContent = effectInput === 'mouse' ? 'Pointer input'
    : inDemo ? 'Simulated feed' : cameraOn ? 'Camera feed' : 'Camera off';
}

function renderCamera() {
  cameraView.hidden = !cameraOn;
  viewfinder.dataset.camera = String(cameraOn);
  const note = byId('camera-message');
  note.textContent = cameraStatus;
  note.hidden = !cameraStatus;
  renderTransport();
}

function renderMousePad() {
  const harmony = Number(inputs.harmony.value);
  const tremolo = Number(inputs.tremolo.value);
  mousePad.style.setProperty('--mouse-x', harmony + '%');
  mousePad.style.setProperty('--mouse-y', (100 - tremolo) + '%');
  mouseHarmony.textContent = harmony + '%';
  mouseTremolo.textContent = tremolo + '%';
}

function renderSources() {
  for (const id of mixControls) {
    const source = sources[id];
    const label = effectInput === 'mouse' ? 'Mouse pad' : handLabels[id];
    source.textContent = automatic[id] ? label : 'Manual';
    source.setAttribute('aria-pressed', String(automatic[id]));
    source.setAttribute('aria-label', 'Use ' + label.toLowerCase() + ' to control ' + id);
    source.title = automatic[id] ? 'Switch to the slider' : 'Use ' + label.toLowerCase();
  }
}

function renderEffectInput() {
  const mouse = effectInput === 'mouse';
  viewfinder.dataset.effectInput = effectInput;
  byId('mouse-stage').hidden = !mouse;
  byId('mouse-guide').hidden = !mouse;
  byId('hand-guide').hidden = mouse;
  inputButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.control === effectInput)));
  renderSources();
  renderMousePad();
  renderTransport();
}

function renderRange(id) {
  const control = inputs[id];
  const value = Number(control.value);
  const renderedValue = id === 'rate' ? value.toFixed(1) + ' Hz' : value + '%';
  const percentage = (value - Number(control.min)) / (Number(control.max) - Number(control.min)) * 100;
  control.style.setProperty('--fill', percentage + '%');
  outputs[id].value = renderedValue;
  control.setAttribute('aria-valuetext', renderedValue);
  if (effectInput === 'mouse' && mixControls.includes(id)) renderMousePad();
}

function setSource(id, useAutomatic) {
  automatic[id] = useAutomatic;
  renderSources();
}

function publishParameters() {
  const voices = intervals.value === 'custom'
    ? customVoices.map((voice) => voice.value === 'off' ? null : Number(voice.value))
    : intervals.value.split(',').map(Number);
  const signature = [...ranges.map((id) => inputs[id].value), scale.value, root.value, ...voices].join(':');
  if (signature === parameterSignature) return;
  parameterSignature = signature;
  audio.setParameters({
    harmony: Number(inputs.harmony.value) / 100,
    intervals: voices,
    tremolo: Number(inputs.tremolo.value) / 100,
    rate: Number(inputs.rate.value),
    volume: Number(inputs.volume.value) / 100,
    correction: Number(inputs.correction.value) / 100,
    scale: scale.value,
    root: Number(root.value),
  });
}

function setMixValue(id, value) {
  const next = String(Math.round(Math.min(100, Math.max(0, value))));
  if (inputs[id].value === next) return;
  inputs[id].value = next;
  renderRange(id);
}

function setGestureValue(id, value) {
  const current = Number(inputs[id].value);
  const difference = value - current;
  setMixValue(id, Math.abs(difference) <= 3 ? value : current + difference * 0.22);
}

function stopCamera() {
  cameraRequest++;
  tracking?.stop();
  tracking = null;
  cameraOn = false;
  cameraStatus = '';
  hands = { left: null, right: null };
  renderCamera();
}

async function startCamera(current) {
  const request = ++cameraRequest;
  const isCurrent = () => request === cameraRequest && session === current && mode === 'live' && effectInput === 'hands';
  cameraStatus = 'Starting camera…';
  renderCamera();
  try {
    const { HandTracker } = await import('./tracking.js');
    if (!isCurrent()) return;
    const tracker = new HandTracker(cameraView, (frame) => {
      if (isCurrent()) hands = frame;
    });
    tracking = tracker;
    await tracker.start();
    if (!isCurrent()) return;
    cameraOn = true;
    cameraStatus = '';
    renderCamera();
  } catch (error) {
    if (!isCurrent()) return;
    tracking?.stop();
    tracking = null;
    cameraOn = false;
    cameraStatus = error.name === 'NotAllowedError'
      ? 'Camera access denied. Try Mouse or use the effect sliders.'
      : 'Camera unavailable. Try Mouse or use the effect sliders.';
    renderCamera();
  }
}

function selectEffectInput(next) {
  if (next === effectInput) return;
  effectInput = next;
  automatic = automaticByInput[next];
  for (const id of mixControls) {
    if (!automatic[id]) setMixValue(id, manualValues[id]);
  }
  if (next === 'mouse') stopCamera();
  else if (mode === 'live' && session) void startCamera(session);
  renderEffectInput();
  publishParameters();
}

function applyPointer(event) {
  const { left, top, width, height } = mousePad.getBoundingClientRect();
  if (!width || !height) return;
  const x = (event.clientX - left) / width;
  const y = (event.clientY - top) / height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  if (automatic.harmony) setMixValue('harmony', x * 100);
  if (automatic.tremolo) setMixValue('tremolo', (1 - y) * 100);
  publishParameters();
}

const directions = {
  ArrowLeft: ['harmony', -1],
  ArrowRight: ['harmony', 1],
  ArrowDown: ['tremolo', -1],
  ArrowUp: ['tremolo', 1],
};

function applyArrow(event) {
  const direction = directions[event.key];
  if (!direction || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  const [id, sign] = direction;
  if (!automatic[id]) setSource(id, true);
  const amount = event.shiftKey ? 10 : 5;
  setMixValue(id, Number(inputs[id].value) + amount * sign);
  publishParameters();
  mouseAnnouncement.textContent = 'Harmony ' + mouseHarmony.textContent + ', tremolo ' + mouseTremolo.textContent;
}

async function stopSession() {
  if (stopping) return;
  stopping = true;
  transport.disabled = true;
  session = null;
  stopCamera();
  try {
    await layers.stop();
  } finally {
    audio.stop();
    stopping = false;
    transport.disabled = false;
  }
  if (effectInput === 'hands') {
    for (const id of mixControls) setMixValue(id, manualValues[id]);
  }
  renderTransport();
  displayMessage(messages[mode]);
  publishParameters();
}

function audioError(error) {
  if (error.name === 'NotAllowedError') return 'Microphone access was denied. Allow it in your browser to sing live.';
  if (error.name === 'NotFoundError') return 'No microphone was found. Connect a microphone to sing live.';
  if (error.name === 'NotReadableError') return 'The microphone is busy or unavailable. Check your device and try again.';
  if (!window.isSecureContext) return 'Live audio requires HTTPS or localhost.';
  return 'Audio couldn’t start. Check your audio input and try again.';
}

async function startSession() {
  const current = { pending: true };
  session = current;
  displayMessage(messages[mode]);
  renderTransport();
  try {
    const startingAudio = audio.start(mode);
    if (mode === 'live' && effectInput === 'hands') void startCamera(current);
    const started = await startingAudio;
    if (session !== current) return;
    if (!started) {
      await stopSession();
      return;
    }
    current.pending = false;
    demoStart = performance.now();
    parameterSignature = '';
    publishParameters();
    renderTransport();
  } catch (error) {
    if (session !== current) return;
    await stopSession();
    displayMessage(audioError(error), true);
  }
}

function asNoteName(midi) {
  const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  return names[midi % 12] + (Math.floor(midi / 12) - 1);
}

function meter(element, level) {
  const clamped = Math.min(1, Math.max(0, level));
  element.firstElementChild.style.transform = 'scaleX(' + clamped + ')';
  element.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
}

function refresh(now) {
  const active = Boolean(session && !session.pending);
  if (effectInput === 'hands' && active && mode === 'demo') {
    const position = (now - demoStart) / 1000;
    const spread = 0.56 + Math.sin(position * 1.045) * 0.34;
    const pinch = Math.pow(Math.max(0, Math.sin(position * 0.89 - 0.65)), 1.45) * 0.86;
    if (automatic.harmony) setGestureValue('harmony', spread * 100);
    if (automatic.tremolo) setGestureValue('tremolo', pinch * 100);
  } else if (effectInput === 'hands' && active && cameraOn) {
    if (automatic.harmony) setGestureValue('harmony', (hands.left?.value ?? 0) * 100);
    if (automatic.tremolo) setGestureValue('tremolo', (hands.right?.value ?? 0) * 100);
  }
  publishParameters();
  const sample = audio.sample();
  if (effectInput === 'hands') {
    drawHands(gestureView, {
      mode, active, camera: cameraOn ? cameraView : null, hands,
      harmony: Number(inputs.harmony.value) / 100,
      tremolo: Number(inputs.tremolo.value) / 100,
      now,
    });
  }
  drawWaveform(waveform, sample?.waveform);
  if (now - lastMeterTime > 70) {
    meter(meters[0], sample?.input ?? 0);
    meter(meters[1], sample?.output ?? 0);
    const note = sample?.note;
    const cents = sample?.cents;
    byId('note').textContent = Number.isFinite(note) ? asNoteName(Math.round(note)) : '—';
    byId('cents').textContent = Number.isFinite(cents) ? (cents > 0 ? '+' : '') + Math.round(cents) + '¢' : '';
    lastMeterTime = now;
  }
  requestAnimationFrame(refresh);
}

transport.addEventListener('click', () => {
  if (session) void stopSession();
  else void startSession();
});
for (const button of inputButtons) {
  button.addEventListener('click', () => selectEffectInput(button.dataset.control));
}
mousePad.addEventListener('pointermove', applyPointer);
mousePad.addEventListener('pointerdown', (event) => {
  if (event.button === 0) applyPointer(event);
});
mousePad.addEventListener('keydown', applyArrow);
for (const button of modeButtons) {
  button.addEventListener('click', () => {
    if (stopping || mode === button.dataset.mode) return;
    mode = button.dataset.mode;
    for (const id of mixControls) setSource(id, true);
    void stopSession();
  });
}
for (const name of mixControls) {
  sources[name].addEventListener('click', () => {
    if (automatic[name]) manualValues[name] = Number(inputs[name].value);
    setSource(name, !automatic[name]);
  });
}
for (const id of ranges) {
  inputs[id].addEventListener('input', () => {
    if (mixControls.includes(id)) {
      manualValues[id] = Number(inputs[id].value);
      setSource(id, false);
    }
    renderRange(id);
    publishParameters();
  });
  renderRange(id);
}
for (const select of [root, scale, intervals, ...customVoices]) {
  select.addEventListener('change', () => {
    root.hidden = scale.value === 'chromatic';
    byId('custom-voices').hidden = intervals.value !== 'custom';
    publishParameters();
  });
}
window.addEventListener('pagehide', () => {
  cameraRequest++;
  tracking?.stop();
  audio.stop();
});
renderEffectInput();
publishParameters();
requestAnimationFrame(refresh);
