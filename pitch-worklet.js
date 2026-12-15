import { PitchCorrection } from './pitch-correction.js';

const SCALES = ['chromatic', 'major', 'minor'];
const TWO_PI = 2 * Math.PI;

function parameter(name, defaultValue, minValue, maxValue) {
  return { name, defaultValue, minValue, maxValue, automationRate: 'k-rate' };
}

function unit(value) {
  return Math.max(0, Math.min(1, value));
}

const MARK_HISTORY = 128;
const WINDOW_SIZE = 1024;
const GRAIN_WINDOW = Float32Array.from({ length: WINDOW_SIZE + 1 },
  (_, index) => 0.5 + 0.5 * Math.cos(Math.PI * index / WINDOW_SIZE));

class VocalGrains {
  constructor(rate, lookaheadFrames = Math.ceil(rate * 0.046)) {
    this.rate = rate;
    this.delay = lookaheadFrames;
    this.analysisDelay = Math.ceil(rate * 0.012);
    this.source = new Float32Array(2 ** Math.ceil(Math.log2(rate * 0.13)));
    this.mask = this.source.length - 1;
    this.marks = new Float64Array(MARK_HISTORY);
    this.periods = new Float64Array(MARK_HISTORY);
    this.confidence = new Float32Array(MARK_HISTORY);
    this.reference = new Float64Array(WINDOW_SIZE);
    this.markCount = 0;
    this.lastMark = null;
    this.frame = 0;
    this.voices = Array.from({ length: 3 }, () => ({
      sum: new Float64Array(this.source.length),
      weight: new Float64Array(this.source.length),
      center: null,
      nextFrame: 0,
      coverage: 0,
    }));
  }

  write(input, frames, frequency, confidence) {
    for (let index = 0; index < frames; index++) {
      this.source[(this.frame + index) & this.mask] = input[index] || 0;
    }
    if (!(frequency > 0) || confidence < 0.76) {
      this.lastMark = null;
      return;
    }

    const period = this.rate / frequency;
    const analysisEnd = this.frame + frames - this.analysisDelay;
    if (this.lastMark === null) {
      const precedingMark = this.markCount > 0 ? this.marks[(this.markCount - 1) % MARK_HISTORY] : 2;
      const first = Math.max(Math.floor(precedingMark) + 1, Math.ceil(analysisEnd - period));
      if (first >= analysisEnd) return;
      let mark = first;
      let slope = 0;
      for (let frame = first; frame < analysisEnd; frame++) {
        const strength = Math.abs(this.source[frame & this.mask] - this.source[(frame - 1) & this.mask]);
        if (strength > slope) {
          slope = strength;
          mark = frame;
        }
      }
      this.addMark(mark, period, confidence);
    }

    while (this.lastMark + period * 1.26 < analysisEnd) {
      const mark = this.matchNextMark(this.lastMark, period);
      this.addMark(mark, period, confidence);
    }
  }

  matchNextMark(previous, period) {
    const expected = previous + period;
    const radius = Math.max(4, Math.round(period * 0.18));
    const stride = Math.max(1, Math.floor(period / 100));
    const start = Math.round(expected - period * 0.24);
    const end = Math.round(expected + period * 0.24);
    let samples = 0;
    for (let offset = -radius; offset <= radius; offset += stride) {
      this.reference[samples++] = this.sampleAt(previous + offset);
    }

    let best = Math.round(expected);
    let bestScore = -Infinity;
    for (let candidate = start; candidate <= end; candidate++) {
      const score = this.markAlignment(candidate, expected, period, radius, stride, samples);
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }
    if (best === start || best === end) return best;
    const previousScore = this.markAlignment(best - 1, expected, period, radius, stride, samples);
    const nextScore = this.markAlignment(best + 1, expected, period, radius, stride, samples);
    const curvature = previousScore - 2 * bestScore + nextScore;
    const fraction = curvature < 0 ? 0.5 * (previousScore - nextScore) / curvature : 0;
    return best + Math.max(-0.5, Math.min(0.5, fraction));
  }

  markAlignment(candidate, expected, period, radius, stride, samples) {
    let correlation = 0;
    let power = 0;
    let position = candidate - radius;
    for (let index = 0; index < samples; index++) {
      const value = this.source[position & this.mask];
      correlation += this.reference[index] * value;
      power += value * value;
      position += stride;
    }
    const proximity = 1 - 0.82 * ((candidate - expected) / period) ** 2;
    return proximity * correlation / Math.sqrt(power + 0.00000001);
  }

  addMark(frame, period, confidence) {
    const index = this.markCount % MARK_HISTORY;
    this.marks[index] = frame;
    this.periods[index] = period;
    this.confidence[index] = confidence;
    this.markCount++;
    this.lastMark = frame;
  }

  nearestMark(frame) {
    const oldest = Math.max(0, this.markCount - MARK_HISTORY);
    for (let index = this.markCount - 1; index >= oldest; index--) {
      const now = index % MARK_HISTORY;
      if (index === oldest) return now;
      const before = (index - 1) % MARK_HISTORY;
      if (frame >= (this.marks[now] + this.marks[before]) * 0.5) return now;
    }
    return -1;
  }

  sampleAt(frame) {
    const index = Math.floor(frame);
    const fraction = frame - index;
    const before = this.source[(index - 1) & this.mask];
    const first = this.source[index & this.mask];
    const second = this.source[(index + 1) & this.mask];
    const after = this.source[(index + 2) & this.mask];
    return first + 0.5 * fraction * (second - before + fraction * (
      2 * before - 5 * first + 4 * second - after
      + fraction * (3 * (first - second) + after - before)
    ));
  }

  queueGrain(voice, frame, ratio) {
    const candidate = this.nearestMark((voice.center ?? frame) - this.delay);
    if (candidate >= 0 && voice.center === null) {
      voice.center = frame + this.periods[candidate];
    }
    const center = voice.center ?? frame;
    const requested = center - this.delay;
    const mark = this.nearestMark(requested);
    const period = this.periods[mark];
    if (mark < 0 || Math.abs(this.marks[mark] - requested) > period * 0.70) {
      voice.center = null;
      voice.nextFrame = frame + 48;
      return;
    }

    const extent = period * (1 + 0.20 * Math.max(0, 1 - ratio));
    const start = Math.ceil(center - extent);
    if (start > frame) {
      voice.nextFrame = start;
      return;
    }

    // Reposition intact periods instead of resampling them, preserving the voice's formants.
    const strength = unit((this.confidence[mark] - 0.76) / 0.18);
    const end = Math.ceil(center + extent);
    for (let index = frame; index < end; index++) {
      const offset = index - center;
      const windowIndex = Math.min(WINDOW_SIZE, Math.round(Math.abs(offset) * WINDOW_SIZE / extent));
      const weight = GRAIN_WINDOW[windowIndex] * strength;
      const target = index & this.mask;
      voice.sum[target] += weight * this.sampleAt(this.marks[mark] + offset);
      voice.weight[target] += weight;
    }
    voice.center = center + period / ratio;
    voice.nextFrame = frame + 1;
  }

  render(index, frame, ratio, enabled) {
    const voice = this.voices[index];
    if (enabled && frame >= voice.nextFrame) this.queueGrain(voice, frame, ratio);
    if (!enabled) voice.center = null;
    const position = frame & this.mask;
    const weight = voice.weight[position];
    const sample = voice.sum[position];
    voice.weight[position] = 0;
    voice.sum[position] = 0;
    voice.coverage = unit(weight * 2);
    return sample / Math.max(0.50, weight);
  }

  delayedLead(frame) {
    return this.source[(frame - this.delay) & this.mask];
  }
}

class PalmVocalEffects extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      parameter('harmony', 0, 0, 1),
      parameter('voiceOne', 4, -12, 12),
      parameter('voiceTwo', 7, -12, 12),
      parameter('voiceOneOn', 1, 0, 1),
      parameter('voiceTwoOn', 1, 0, 1),
      parameter('tremolo', 0, 0, 1),
      parameter('rate', 6, 0.1, 30),
      parameter('correction', 0.5, 0, 1),
      parameter('scale', 0, 0, 2),
      parameter('root', 0, 0, 11),
    ];
  }

  constructor({ processorOptions } = {}) {
    super();
    this.tuning = new PitchCorrection(sampleRate);
    this.grains = new VocalGrains(sampleRate, processorOptions?.lookaheadFrames);
    this.ratios = null;
    this.smoothing = 1 - Math.exp(-1 / (sampleRate * 0.025));
    this.leadSmoothing = 1 - Math.exp(-1 / (sampleRate * 0.008));
    this.leadDelayBlend = null;
    this.tunedBlend = 0;
    this.tuningRatios = new Float64Array(32).fill(1);
    this.tuningBlock = 0;
    this.harmony = null;
    this.voiceOneMix = null;
    this.voiceTwoMix = null;
    this.tremolo = null;
    this.rate = null;
    this.tremoloPhase = 0;
    this.framesUntilNote = 0;
    this.emptyInput = new Float32Array(128);
  }

  reportNote(frameCount) {
    this.framesUntilNote -= frameCount;
    if (this.framesUntilNote > 0) return;
    this.framesUntilNote = Math.round(sampleRate / 16);
    const frequency = this.tuning.frequency;
    const note = this.tuning.targetNote;
    const cents = frequency > 0 && note !== null
      ? 100 * (69 + 12 * Math.log2(frequency / 440) - note) : null;
    this.port.postMessage({ note: cents === null ? null : note, cents });
  }

  process(inputs, outputs, parameters) {
    const [left, right] = outputs[0];
    const input = inputs[0][0] ?? this.emptyInput;
    const root = Math.round(parameters.root[0]);
    const scale = SCALES[Math.round(parameters.scale[0])];
    const correction = parameters.correction[0];
    const ratio = this.tuning.process(input, correction, root, scale);
    this.tuningRatios[this.tuningBlock & 31] = ratio;
    // Match the pitch estimate's analysis window to the delayed vocal stream.
    const tuningDelay = Math.min(31, Math.round(sampleRate * 0.020 / left.length));
    const leadRatio = correction > 0 ? this.tuningRatios[(this.tuningBlock - tuningDelay) & 31] : 1;
    this.tuningBlock++;
    const firstRatio = leadRatio * 2 ** (parameters.voiceOne[0] / 12);
    const secondRatio = leadRatio * 2 ** (parameters.voiceTwo[0] / 12);
    this.ratios ??= [leadRatio, firstRatio, secondRatio];
    const targetHarmony = parameters.harmony[0];
    const targetVoiceOne = parameters.voiceOneOn[0];
    const targetVoiceTwo = parameters.voiceTwoOn[0];
    const targetTremolo = parameters.tremolo[0];
    const targetRate = parameters.rate[0];
    this.harmony ??= targetHarmony;
    this.voiceOneMix ??= targetVoiceOne;
    this.voiceTwoMix ??= targetVoiceTwo;
    this.tremolo ??= targetTremolo;
    this.rate ??= targetRate;
    const delayTarget = Number(correction > 0);
    this.leadDelayBlend ??= delayTarget;
    this.grains.write(input, left.length, this.tuning.frequency, this.tuning.confidence);

    for (let index = 0; index < left.length; index++) {
      const current = input[index] || 0;
      const frame = this.grains.frame++;
      this.ratios[0] += (leadRatio - this.ratios[0]) * this.smoothing;
      this.ratios[1] += (firstRatio - this.ratios[1]) * this.smoothing;
      this.ratios[2] += (secondRatio - this.ratios[2]) * this.smoothing;
      this.harmony += (targetHarmony - this.harmony) * this.smoothing;
      this.voiceOneMix += (targetVoiceOne - this.voiceOneMix) * this.smoothing;
      this.voiceTwoMix += (targetVoiceTwo - this.voiceTwoMix) * this.smoothing;
      this.tremolo += (targetTremolo - this.tremolo) * this.smoothing;
      this.rate += (targetRate - this.rate) * this.smoothing;
      this.leadDelayBlend += (delayTarget - this.leadDelayBlend) * this.leadSmoothing;

      const delayed = this.grains.delayedLead(frame);
      const naturalLead = current + (delayed - current) * this.leadDelayBlend;
      const leadShift = unit((Math.abs(1 - this.ratios[0]) - 0.0009) / 0.0018);
      const tuned = this.grains.render(0, frame, this.ratios[0], correction > 0 && leadShift > 0);
      const coverage = this.grains.voices[0].coverage;
      this.tunedBlend += (leadShift * coverage - this.tunedBlend) * this.leadSmoothing;
      const vocal = naturalLead + (tuned - naturalLead) * this.tunedBlend * coverage;

      const wet = this.harmony * 0.48;
      const firstWet = wet * this.voiceOneMix;
      const secondWet = wet * this.voiceTwoMix;
      const first = this.grains.render(1, frame, this.ratios[1], firstWet > 0.0001) * firstWet;
      const second = this.grains.render(2, frame, this.ratios[2], secondWet > 0.0001) * secondWet;
      const leadMix = 1 - 0.06 * this.harmony * (
        this.voiceOneMix * this.grains.voices[1].coverage + this.voiceTwoMix * this.grains.voices[2].coverage
      );
      const lead = vocal * leadMix;
      const modulation = 1 - this.tremolo * (0.5 - 0.5 * Math.cos(this.tremoloPhase));
      this.tremoloPhase += TWO_PI * this.rate / sampleRate;
      if (this.tremoloPhase >= TWO_PI) this.tremoloPhase -= TWO_PI;

      left[index] = (lead + 0.82 * first + 0.43 * second) * modulation;
      if (right) right[index] = (lead + 0.43 * first + 0.82 * second) * modulation;
    }
    this.reportNote(left.length);
    return true;
  }
}

registerProcessor('palm-vocal-effects', PalmVocalEffects);

const CAPTURE_CHUNK_FRAMES = 8192;

class PalmStemCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.take = null;
    this.renderedThrough = 0;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'begin') {
        this.take = { id: data.id, startFrame: data.startFrame, endFrame: Infinity,
          count: 0, channels: null, offset: 0 };
      } else if (this.take?.id === data.id) {
        if (data.type === 'finish') {
          this.take.endFrame = data.endFrame;
          if (this.renderedThrough >= data.endFrame) this.finish();
        } else this.take = null;
      }
    };
  }

  finish() {
    this.flush();
    this.port.postMessage({ type: 'finished', id: this.take.id });
    this.take = null;
  }

  flush() {
    const { id, channels, offset, count } = this.take;
    if (!count) return;
    this.port.postMessage({ type: 'chunk', id, channels, offset, count },
      channels.map(channel => channel.buffer));
    this.take.channels = null;
    this.take.count = 0;
  }

  process(inputs, outputs) {
    const [inputLeft, inputRight = inputLeft] = inputs[0];
    const [left, right] = outputs[0];
    if (inputLeft) left.set(inputLeft);
    if (inputRight) right.set(inputRight);
    this.renderedThrough = currentFrame + left.length;
    const take = this.take;
    if (!take) return true;

    let frame = Math.max(0, take.startFrame - currentFrame);
    const limit = Math.min(left.length, take.endFrame - currentFrame);
    while (frame < limit) {
      if (!take.channels) {
        take.channels = [new Float32Array(CAPTURE_CHUNK_FRAMES), new Float32Array(CAPTURE_CHUNK_FRAMES)];
        take.offset = currentFrame + frame - take.startFrame;
      }
      const frames = Math.min(CAPTURE_CHUNK_FRAMES - take.count, limit - frame);
      take.channels[0].set(left.subarray(frame, frame + frames), take.count);
      take.channels[1].set(right.subarray(frame, frame + frames), take.count);
      take.count += frames;
      frame += frames;
      if (take.count === CAPTURE_CHUNK_FRAMES) this.flush();
    }
    if (this.renderedThrough >= take.endFrame) this.finish();
    return true;
  }
}

registerProcessor('palm-stem-capture', PalmStemCapture);
