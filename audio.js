const SCALE_INDICES = { chromatic: 0, major: 1, minor: 2 };
const DEFAULT_PARAMETERS = {
  harmony: 0,
  intervals: [4, 7],
  tremolo: 0,
  rate: 6,
  volume: 0.75,
  correction: 0.5,
  scale: 'chromatic',
  root: 0,
};

const DEMO_PHRASE = [
  [57, 0.53, -23, 'eh'], [60, 0.4, 13, 'ah'], [64, 0.73, -22, 'oh'],
  [62, 0.53, 18, 'ah'], [60, 0.43, -15, 'eh'], [57, 0.9, 21, 'oh'],
  [0, 0.29], [55, 0.49, -18, 'oh'], [57, 0.42, 12, 'eh'],
  [60, 0.61, -19, 'ah'], [59, 0.41, 21, 'eh'], [57, 0.95, 14, 'oh'],
  [0, 0.31],
];
const VOWELS = {
  ah: [730, 1120, 2480],
  eh: [520, 1710, 2610],
  oh: [465, 870, 2430],
};

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function bounded(value, previous, minimum = 0, maximum = 1) {
  return Number.isFinite(value) ? clamp(value, minimum, maximum) : previous;
}

function formant(frequency, center, width) {
  return 1 / (1 + ((frequency - center) / width) ** 2);
}

function synthesizeDemoBuffer(context) {
  const sampleRate = context.sampleRate;
  const phraseFrames = DEMO_PHRASE.reduce((total, [, duration]) => {
    return total + Math.round(duration * sampleRate);
  }, 0);
  const buffer = context.createBuffer(1, phraseFrames, sampleRate);
  const samples = buffer.getChannelData(0);
  let offset = 0;
  let phase = 0;
  let noiseSeed = 619;
  let previousNoise = 0;

  for (const [note, duration, detune, vowel] of DEMO_PHRASE) {
    const frames = Math.round(duration * sampleRate);
    if (!note) {
      offset += frames;
      continue;
    }

    const frequency = 440 * 2 ** ((note - 69 + detune / 100) / 12);
    const [first, second, third] = VOWELS[vowel];
    const weights = Array.from({ length: 16 }, (_, index) => {
      const harmonic = index + 1;
      const overtone = harmonic * frequency;
      const resonance = 0.18 + 1.2 * formant(overtone, first, 145)
        + 0.56 * formant(overtone, second, 185) + 0.22 * formant(overtone, third, 260);
      return resonance / harmonic ** 1.13 + (harmonic === 1 ? 0.36 : 0);
    });

    for (let frame = 0; frame < frames; frame++) {
      const time = frame / sampleRate;
      const onset = Math.min(1, time / 0.085);
      const release = Math.min(1, (duration - time) / 0.11);
      const envelope = onset ** 1.45 * release ** 1.2;
      const scoop = -26 * Math.exp(-time / 0.044);
      const vibrato = 13 * Math.sin(2 * Math.PI * 5.4 * time) * Math.min(1, time / 0.25);
      phase += 2 * Math.PI * frequency * 2 ** ((scoop + vibrato) / 1200) / sampleRate;
      if (phase >= 2 * Math.PI) phase -= 2 * Math.PI;

      let tone = 0;
      for (let harmonic = 0; harmonic < weights.length; harmonic++) {
        tone += weights[harmonic] * Math.sin((harmonic + 1) * phase + 0.25 * harmonic);
      }
      noiseSeed = (Math.imul(noiseSeed, 1664525) + 1013904223) >>> 0;
      const noise = noiseSeed / 2147483648 - 1;
      const breath = (noise - previousNoise) * (0.005 + 0.009 * (1 - onset));
      previousNoise = noise;
      samples[offset + frame] = envelope * (0.26 * tone + breath);
    }
    offset += frames;
  }
  return buffer;
}

async function loadDemoBuffer(context, signal) {
  try {
    const response = await fetch(new URL('./media/demo-vocal.wav', import.meta.url), { signal });
    if (!response.ok) throw new Error('The demo recording could not be loaded.');
    return await context.decodeAudioData(await response.arrayBuffer());
  } catch (error) {
    if (signal.aborted) throw error;
    return synthesizeDemoBuffer(context);
  }
}

function meterLevel(samples) {
  let power = 0;
  for (const value of samples) power += value * value;
  const rms = Math.sqrt(power / samples.length);
  const decibels = 20 * Math.log10(Math.max(rms, 0.000001));
  return clamp((decibels + 56) / 56, 0, 1);
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

function createAudioContext() {
  const AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!AudioContext) throw new Error('This browser does not support Web Audio.');
  return new AudioContext({ latencyHint: 'interactive' });
}

function closeAudioContext(context) {
  if (context && context.state !== 'closed') return context.close().catch(() => {});
  return Promise.resolve();
}

function createMonitor(context, volume, fftSize) {
  const mix = context.createDynamicsCompressor();
  mix.threshold.value = -4;
  mix.knee.value = 2;
  mix.ratio.value = 18;
  mix.attack.value = 0.001;
  mix.release.value = 0.09;
  const master = context.createGain();
  master.gain.value = volume;
  const output = context.createAnalyser();
  output.fftSize = fftSize;
  mix.connect(master).connect(output).connect(context.destination);
  return { mix, master, output };
}

function loadLayerBuffer(context, layer) {
  if (layer.buffer) return layer.buffer;
  if (!layer.channels?.length || !layer.channels[0]?.length) {
    throw new Error('This layer has no audio to play.');
  }
  const { channels, sampleRate } = layer;
  const buffer = context.createBuffer(channels.length, channels[0].length, sampleRate);
  channels.forEach((channel, index) => buffer.copyToChannel(channel, index));
  return buffer;
}

function harmonyInterval(value, previous) {
  return value === null ? null : bounded(value, previous, -12, 12);
}

export class AudioEngine {
  constructor() {
    this.parameters = { ...DEFAULT_PARAMETERS };
    this.context = null;
    this.startController = null;
    this.stream = null;
    this.graph = null;
    this.transport = null;
    this.take = null;
    this.nextTakeId = 0;
    this.note = null;
    this.cents = null;
    this.inputSamples = new Float32Array(1024);
    this.outputSamples = new Float32Array(1024);
    this.waveform = new Float32Array(256);
  }

  async start(mode) {
    if (mode !== 'demo' && mode !== 'live') throw new Error('Choose demo or live input.');
    this.stop();
    if (mode === 'live' && !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access requires HTTPS or localhost.');
    }

    const context = createAudioContext();
    this.context = context;
    const controller = new AbortController();
    this.startController = controller;
    try {
      if (!context.audioWorklet) throw new Error('Audio effects require HTTPS or localhost.');
      const streamRequest = mode === 'live' ? navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      }).then(stream => {
        if (this.context === context) this.stream = stream;
        else stopTracks(stream);
        return stream;
      }) : null;

      const [, , stream, demoBuffer] = await Promise.all([
        context.resume(),
        context.audioWorklet.addModule(new URL('./pitch-worklet.js', import.meta.url)),
        streamRequest,
        mode === 'demo' ? loadDemoBuffer(context, controller.signal) : null,
      ]);
      if (this.context !== context) return false;

      const source = stream ? context.createMediaStreamSource(stream) : context.createBufferSource();
      if (!stream) {
        source.buffer = demoBuffer;
        source.loop = true;
      }

      const highPass = context.createBiquadFilter();
      highPass.type = 'highpass';
      highPass.frequency.value = 65;
      const input = context.createAnalyser();
      input.fftSize = this.inputSamples.length;
      const lookaheadFrames = Math.ceil(context.sampleRate * 0.046);
      const effects = new AudioWorkletNode(context, 'palm-vocal-effects', {
        channelCount: 1,
        channelCountMode: 'explicit',
        outputChannelCount: [2],
        processorOptions: { lookaheadFrames },
        parameterData: this.effectValues(),
      });
      effects.port.onmessage = ({ data }) => {
        if (this.context !== context) return;
        this.note = data.note;
        this.cents = data.cents;
      };

      const compressor = context.createDynamicsCompressor();
      compressor.threshold.value = -13;
      compressor.knee.value = 12;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.13;
      const capture = new AudioWorkletNode(context, 'palm-stem-capture', {
        channelCount: 2,
        channelCountMode: 'explicit',
        outputChannelCount: [2],
      });
      capture.port.onmessage = ({ data }) => this.receiveTakeMessage(data);
      const monitor = createMonitor(context, this.parameters.volume, this.outputSamples.length);

      source.connect(highPass).connect(input).connect(effects).connect(compressor)
        .connect(capture).connect(monitor.mix);
      this.graph = { source, input, effects, capture, lookaheadFrames, ...monitor };
      if (!stream) source.start();
      return true;
    } catch (error) {
      if (this.context !== context) return false;
      this.stop();
      throw error;
    }
  }

  stop() {
    const context = this.context;
    this.context = null;
    this.startController?.abort();
    this.startController = null;
    this.stopPlayback();
    this.take?.resolve?.(null);
    this.take = null;
    if (this.graph) {
      this.graph.source.disconnect();
      this.graph.effects.port.close();
      this.graph.capture.port.close();
    }
    stopTracks(this.stream);
    this.stream = null;
    this.graph = null;
    this.note = null;
    this.cents = null;
    return closeAudioContext(context);
  }

  effectValues() {
    const { harmony, intervals, tremolo, rate, correction, scale, root } = this.parameters;
    const [first, second] = intervals;
    return {
      harmony, tremolo, rate, correction, scale: SCALE_INDICES[scale], root,
      voiceOneOn: Number(first !== null),
      voiceTwoOn: Number(second !== null),
      ...(first !== null ? { voiceOne: first } : {}),
      ...(second !== null ? { voiceTwo: second } : {}),
    };
  }

  setParameters(next) {
    const previous = this.parameters;
    const intervals = next.intervals;
    this.parameters = {
      harmony: bounded(next.harmony, previous.harmony),
      intervals: [
        harmonyInterval(intervals?.[0], previous.intervals[0]),
        harmonyInterval(intervals?.[1], previous.intervals[1]),
      ],
      tremolo: bounded(next.tremolo, previous.tremolo),
      rate: bounded(next.rate, previous.rate, 0.1, 30),
      volume: bounded(next.volume, previous.volume),
      correction: bounded(next.correction, previous.correction),
      scale: Object.hasOwn(SCALE_INDICES, next.scale) ? next.scale : previous.scale,
      root: Math.round(bounded(next.root, previous.root, 0, 11)),
    };
    if (this.graph) {
      for (const [name, value] of Object.entries(this.effectValues())) {
        const parameter = this.graph.effects.parameters.get(name);
        if (Math.abs(parameter.value - value) > 0.0001) parameter.value = value;
      }
    }
    if (this.parameters.volume !== previous.volume) {
      this.graph?.master.gain.setTargetAtTime(this.parameters.volume, this.context.currentTime, 0.025);
      const transport = this.transport;
      if (transport?.ownsContext) {
        transport.master.gain.setTargetAtTime(this.parameters.volume, transport.context.currentTime, 0.025);
      }
    }
  }

  get transportTime() {
    if (this.take) {
      const { context, startFrame, endFrame } = this.take;
      const position = endFrame ?? context.currentTime * context.sampleRate;
      return Math.max(0, (position - startFrame) / context.sampleRate);
    }
    if (!this.transport) return 0;
    const { context, startTime, duration } = this.transport;
    return clamp(context.currentTime - startTime, 0, duration);
  }

  prepareTransport(layers, context, onEnded, ownsContext) {
    const monitor = ownsContext
      ? createMonitor(context, this.parameters.volume, this.outputSamples.length) : this.graph;
    const stems = layers.map(layer => {
      const source = context.createBufferSource();
      source.buffer = loadLayerBuffer(context, layer);
      const level = bounded(layer.gain, 1, 0, 2);
      const muted = !!layer.muted;
      const gain = context.createGain();
      gain.gain.value = muted ? 0 : level;
      source.connect(gain).connect(monitor.mix);
      return { id: layer.id, source, gain, level, muted };
    });
    const duration = stems.reduce((longest, stem) => Math.max(longest, stem.source.buffer.duration), 0);
    const startFrame = Math.ceil((context.currentTime + 0.08) * context.sampleRate);
    const startTime = startFrame / context.sampleRate;
    const transport = { context, ownsContext, stems, duration, startTime, startFrame,
      master: monitor.master, output: monitor.output };
    this.transport = transport;

    let playing = stems.length;
    for (const stem of stems) {
      if (onEnded) {
        stem.source.onended = () => {
          if (--playing || this.transport !== transport) return;
          this.stopPlayback();
          onEnded();
        };
      }
      stem.source.start(startTime);
    }
    return transport;
  }

  startTake(layers = []) {
    if (!this.graph || this.context.state !== 'running') {
      throw new Error('Start a vocal session before recording a layer.');
    }
    if (this.take) throw new Error('A vocal layer is already being recorded.');
    this.stopPlayback();
    const context = this.context;
    const { startTime, startFrame } = this.prepareTransport(layers, context, null, false);
    const id = ++this.nextTakeId;
    const delayFrames = this.parameters.correction > 0 ? this.graph.lookaheadFrames : 0;
    this.take = { id, context, startFrame, delayFrames, chunks: [], endFrame: null };
    this.graph.capture.port.postMessage({ type: 'begin', id, startFrame: startFrame + delayFrames });
    return { startTime, context };
  }

  stopTake() {
    const take = this.take;
    if (!take) return Promise.resolve(null);
    if (take.finish) return take.finish;

    this.stopPlayback();
    take.endFrame = Math.round(take.context.currentTime * take.context.sampleRate);
    const { id } = take;
    if (take.endFrame <= take.startFrame) {
      this.graph.capture.port.postMessage({ type: 'cancel', id });
      this.take = null;
      return Promise.resolve(null);
    }

    take.finish = new Promise((resolve, reject) => {
      take.resolve = resolve;
      take.reject = reject;
    });
    const tail = take.context.state === 'running' ? take.delayFrames : 0;
    this.graph.capture.port.postMessage({ type: 'finish', id, endFrame: take.endFrame + tail });
    return take.finish;
  }

  receiveTakeMessage(data) {
    const take = this.take;
    if (!take || take.id !== data.id) return;
    if (data.type === 'chunk') {
      take.chunks.push(data);
      return;
    }
    if (data.type !== 'finished') return;
    this.take = null;
    if (!take.chunks.length) {
      take.resolve(null);
      return;
    }

    try {
      const length = take.endFrame - take.startFrame;
      const buffer = take.context.createBuffer(2, length, take.context.sampleRate);
      for (const { offset, count, channels } of take.chunks) {
        const frames = Math.min(length - offset, count);
        if (frames > 0) {
          buffer.copyToChannel(channels[0].subarray(0, frames), 0, offset);
          buffer.copyToChannel(channels[1].subarray(0, frames), 1, offset);
        }
      }
      take.resolve(buffer);
    } catch (error) {
      take.reject(error);
    }
  }

  async playLayers(layers, { onEnded } = {}) {
    if (this.take) throw new Error('Finish recording before playing saved layers.');
    this.stopPlayback();
    if (!layers.length) return 0;
    const ownsContext = !this.graph;
    const context = ownsContext ? createAudioContext() : this.context;
    const resume = context.resume();
    let transport;
    try {
      transport = this.prepareTransport(layers, context, onEnded ?? (() => {}), ownsContext);
      await resume;
      return this.transport === transport ? transport.duration : 0;
    } catch (error) {
      resume.catch(() => {});
      if (transport && this.transport !== transport) return 0;
      if (this.transport?.context === context) this.stopPlayback();
      else if (ownsContext) closeAudioContext(context);
      throw error;
    }
  }

  stopPlayback() {
    const transport = this.transport;
    if (!transport) return;
    this.transport = null;
    for (const stem of transport.stems) {
      stem.source.onended = null;
      stem.source.stop();
      stem.source.disconnect();
      stem.gain.disconnect();
    }
    if (transport.ownsContext) closeAudioContext(transport.context);
  }

  setLayerMix(id, { gain, muted }) {
    const transport = this.transport;
    const stem = transport?.stems.find(candidate => candidate.id === id);
    if (!stem) return;
    stem.level = bounded(gain, stem.level, 0, 2);
    stem.muted = typeof muted === 'boolean' ? muted : stem.muted;
    stem.gain.gain.setTargetAtTime(stem.muted ? 0 : stem.level, transport.context.currentTime, 0.025);
  }

  sample() {
    const output = this.graph?.output ?? this.transport?.output;
    if (!output) {
      this.waveform.fill(0);
      return { input: 0, output: 0, waveform: this.waveform, note: null, cents: null };
    }
    if (this.graph) this.graph.input.getFloatTimeDomainData(this.inputSamples);
    else this.inputSamples.fill(0);
    output.getFloatTimeDomainData(this.outputSamples);
    const last = this.outputSamples.length - 1;
    for (let index = 0; index < this.waveform.length; index++) {
      this.waveform[index] = this.outputSamples[Math.round(index * last / (this.waveform.length - 1))];
    }
    return {
      input: meterLevel(this.inputSamples),
      output: meterLevel(this.outputSamples),
      waveform: this.waveform,
      note: this.note,
      cents: this.cents,
    };
  }
}
