const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11];
const MINOR_STEPS = [0, 2, 3, 5, 7, 8, 10];
const VOICED_THRESHOLD = 0.16;
const MAX_PERIOD_ERROR = 0.28;
const MIN_MEAN_POWER = 0.003 ** 2;

function nearestScaleNote(midiNote, root, scale) {
  const steps = scale === "major" ? MAJOR_STEPS : MINOR_STEPS;
  const rounded = Math.round(midiNote);
  if (scale === "chromatic") return rounded;

  let best = rounded;
  let distance = Infinity;
  for (let candidate = rounded - 2; candidate <= rounded + 2; candidate++) {
    const relative = ((candidate - root) % 12 + 12) % 12;
    if (!steps.includes(relative)) continue;

    const candidateDistance = Math.abs(candidate - midiNote);
    if (candidateDistance < distance) {
      best = candidate;
      distance = candidateDistance;
    }
  }
  return best;
}

export class PitchCorrection {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.decimation = Math.max(1, Math.floor(sampleRate / 11025));
    this.analysisRate = sampleRate / this.decimation;
    this.minimumLag = Math.max(2, Math.floor(this.analysisRate / 1200));
    this.maximumLag = Math.ceil(this.analysisRate / 65);
    this.comparisonLength = Math.round(this.analysisRate * 0.024);
    this.hopLength = Math.round(this.analysisRate * 0.012);
    this.frameLength = this.comparisonLength + this.maximumLag + 1;
    // The mirrored ring keeps every analysis window contiguous.
    this.signal = new Float32Array(this.frameLength * 2);
    this.difference = new Float32Array(this.maximumLag + 2);
    this.highPassDecay = Math.exp(-2 * Math.PI * 45 / this.analysisRate);
    this.writeIndex = 0;
    this.samplesUntilAnalysis = this.frameLength;
    this.decimationCount = 0;
    this.decimationSum = 0;
    this.previousInput = 0;
    this.filteredInput = 0;
    this.frequency = 0;
    this.confidence = 0;
    this.targetNote = null;
    this.detectedNote = null;
    this.ratio = 1;
    this.root = 0;
    this.scale = "chromatic";
  }

  process(input, amount = 1, root = 0, scale = "chromatic") {
    const count = input?.length || 128;
    for (let index = 0; index < count; index++) {
      this.decimationSum += input?.[index] ?? 0;
      this.decimationCount++;
      if (this.decimationCount < this.decimation) continue;

      const sample = this.decimationSum / this.decimation;
      this.decimationSum = 0;
      this.decimationCount = 0;
      this.filteredInput =
        sample - this.previousInput + this.highPassDecay * this.filteredInput;
      this.previousInput = sample;
      this.signal[this.writeIndex] = this.filteredInput;
      this.signal[this.writeIndex + this.frameLength] = this.filteredInput;
      this.writeIndex = (this.writeIndex + 1) % this.frameLength;
      this.samplesUntilAnalysis--;
      if (this.samplesUntilAnalysis === 0) {
        this.analyze();
        this.samplesUntilAnalysis = this.hopLength;
      }
    }

    const activeScale = scale === "major" || scale === "minor" ? scale : "chromatic";
    if (root !== this.root || activeScale !== this.scale) {
      this.root = root;
      this.scale = activeScale;
      this.targetNote = null;
    }
    this.updateTarget();

    if (!(amount > 0)) {
      this.ratio = 1;
      return this.ratio;
    }

    let desired = 1;
    if (this.targetNote !== null) {
      const correction = (this.targetNote - this.detectedNote) * Math.min(1, amount);
      desired = 2 ** (correction / 12);
    }
    const ramp = 1 - Math.exp(-count / (this.sampleRate * 0.025));
    this.ratio += (desired - this.ratio) * ramp;
    return this.ratio;
  }

  updateTarget() {
    if (this.detectedNote === null) {
      this.targetNote = null;
      return;
    }

    const target = nearestScaleNote(this.detectedNote, this.root, this.scale);
    const targetDistance = Math.abs(target - this.detectedNote);
    // Keep small vibrato excursions from changing the target on every frame.
    if (this.targetNote === null ||
        targetDistance + 0.12 < Math.abs(this.targetNote - this.detectedNote)) {
      this.targetNote = target;
    }
  }

  analyze() {
    const end = this.writeIndex + this.frameLength;
    let power = 0;
    for (let index = end - this.hopLength; index < end; index++) {
      power += this.signal[index] ** 2;
    }
    if (power / this.hopLength < MIN_MEAN_POWER) {
      this.clearPitch();
      return;
    }

    const signal = this.signal;
    const difference = this.difference;
    const start = end - this.comparisonLength;
    let cumulative = 0;
    // YIN's cumulative normalized difference penalizes short spurious periods.
    for (let lag = 1; lag <= this.maximumLag + 1; lag++) {
      let sum = 0;
      for (let index = start; index < end; index++) {
        const delta = signal[index] - signal[index - lag];
        sum += delta * delta;
      }
      cumulative += sum;
      difference[lag] = cumulative > 0 ? sum * lag / cumulative : 1;
    }

    let best = this.minimumLag;
    for (let lag = this.minimumLag; lag <= this.maximumLag; lag++) {
      if (difference[lag] < difference[best]) best = lag;
      if (difference[lag] >= VOICED_THRESHOLD) continue;

      best = lag;
      while (best < this.maximumLag && difference[best + 1] < difference[best]) best++;
      break;
    }
    if (difference[best] > MAX_PERIOD_ERROR) {
      this.clearPitch();
      return;
    }

    const left = difference[best - 1];
    const center = difference[best];
    const right = difference[best + 1];
    const curvature = left - 2 * center + right;
    const correction = curvature > 0 ? 0.5 * (left - right) / curvature : 0;
    const period = best + Math.max(-0.5, Math.min(0.5, correction));
    const frequency = this.analysisRate / period;
    const midiNote = 69 + 12 * Math.log2(frequency / 440);

    this.frequency = frequency;
    this.confidence = 1 - center;
    this.detectedNote = this.detectedNote === null ||
      Math.abs(midiNote - this.detectedNote) > 0.8
      ? midiNote
      : this.detectedNote + (midiNote - this.detectedNote) * 0.48;
  }

  clearPitch() {
    this.frequency = 0;
    this.confidence = 0;
    this.detectedNote = null;
    this.targetNote = null;
  }
}
