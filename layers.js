const DATABASE_NAME = 'palm-voice-layers';
const TAKES_STORE = 'takes';
const MIX_STORE = 'mix';

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}

async function openDatabase() {
  const request = indexedDB.open(DATABASE_NAME, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore(TAKES_STORE, { keyPath: 'id' });
    request.result.createObjectStore(MIX_STORE, { keyPath: 'id' });
  };
  const database = await requestResult(request);
  database.onversionchange = () => database.close();
  return database;
}

async function loadLayers(database) {
  const read = database.transaction([TAKES_STORE, MIX_STORE], 'readonly');
  const [takes, settings] = await Promise.all([
    requestResult(read.objectStore(TAKES_STORE).getAll()),
    requestResult(read.objectStore(MIX_STORE).getAll()),
    transactionDone(read),
  ]);
  const mixes = new Map(settings.map((entry) => [entry.id, entry]));
  return takes
    .sort((first, second) => first.created - second.created)
    .map((take) => ({
      name: `Vocal take ${take.number}`,
      gain: 1,
      muted: false,
      ...take,
      ...mixes.get(take.id),
      saved: true,
    }));
}

function mixSettings(layer) {
  const { id, name, gain, muted } = layer;
  return { id, name, gain, muted };
}

async function storeTake(database, layer) {
  const { id, number, created, sampleRate, channels } = layer;
  const write = database.transaction([TAKES_STORE, MIX_STORE], 'readwrite');
  write.objectStore(TAKES_STORE).put({ id, number, created, sampleRate, channels });
  write.objectStore(MIX_STORE).put(mixSettings(layer));
  await transactionDone(write);
}

async function storeMix(database, layer) {
  const write = database.transaction(MIX_STORE, 'readwrite');
  write.objectStore(MIX_STORE).put(mixSettings(layer));
  await transactionDone(write);
}

async function removeTake(database, id) {
  const write = database.transaction([TAKES_STORE, MIX_STORE], 'readwrite');
  write.objectStore(TAKES_STORE).delete(id);
  write.objectStore(MIX_STORE).delete(id);
  await transactionDone(write);
}

function duration(layer) {
  return layer.channels[0].length / layer.sampleRate;
}

function timeLabel(seconds) {
  const rounded = Math.floor(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, '0')}`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(className, text) {
  const node = element('button', className, text);
  node.type = 'button';
  return node;
}

function writeAscii(view, offset, value) {
  for (let index = 0; index < value.length; index++) {
    view.setUint8(offset + index, value.charCodeAt(index));
  }
}

function mixWave(layers) {
  const audible = layers.filter((layer) => !layer.muted && layer.gain > 0);
  const sampleRate = Math.max(...audible.map((layer) => layer.sampleRate));
  const frameCount = Math.ceil(Math.max(...layers.map(duration)) * sampleRate);
  const dataLength = frameCount * 4;
  if (dataLength > 0xffffffff - 36) throw new RangeError('The mix is too large for WAV.');
  const stereo = [new Float32Array(frameCount), new Float32Array(frameCount)];

  for (const layer of audible) {
    const ratio = layer.sampleRate / sampleRate;
    const frames = Math.ceil(duration(layer) * sampleRate);
    stereo.forEach((output, index) => {
      const source = layer.channels[index] ?? layer.channels[0];
      const last = source.length - 1;
      for (let frame = 0; frame < frames; frame++) {
        const position = frame * ratio;
        const lower = Math.min(last, Math.floor(position));
        const upper = Math.min(last, lower + 1);
        const sample = source[lower] + (source[upper] - source[lower]) * (position - lower);
        output[frame] += sample * layer.gain;
      }
    });
  }

  let peak = 0;
  for (const channel of stereo) {
    for (const sample of channel) peak = Math.max(peak, Math.abs(sample));
  }
  const attenuation = peak > 0.98 ? 0.98 / peak : 1;
  const wave = new DataView(new ArrayBuffer(44 + dataLength));
  writeAscii(wave, 0, 'RIFF');
  wave.setUint32(4, 36 + dataLength, true);
  writeAscii(wave, 8, 'WAVE');
  writeAscii(wave, 12, 'fmt ');
  wave.setUint32(16, 16, true);
  wave.setUint16(20, 1, true);
  wave.setUint16(22, 2, true);
  wave.setUint32(24, sampleRate, true);
  wave.setUint32(28, sampleRate * 4, true);
  wave.setUint16(32, 4, true);
  wave.setUint16(34, 16, true);
  writeAscii(wave, 36, 'data');
  wave.setUint32(40, dataLength, true);
  for (let frame = 0; frame < frameCount; frame++) {
    const offset = 44 + frame * 4;
    wave.setInt16(offset, Math.round(stereo[0][frame] * attenuation * 32767), true);
    wave.setInt16(offset + 2, Math.round(stereo[1][frame] * attenuation * 32767), true);
  }
  return new Blob([wave.buffer], { type: 'audio/wav' });
}

export class LayerStudio {
  constructor(audio, isActive, getBacking = () => null) {
    this.audio = audio;
    this.isActive = isActive;
    this.getBacking = getBacking;
    this.recordButton = document.getElementById('layer-record');
    this.playButton = document.getElementById('layer-play');
    this.exportButton = document.getElementById('layer-export');
    this.list = document.getElementById('layer-list');
    this.status = document.getElementById('layer-status');
    this.layers = [];
    this.database = null;
    this.loading = true;
    this.state = 'idle';
    this.playback = 0;
    this.savingTake = null;
    this.statusMessage = null;
    this.statusError = false;

    this.recordButton.addEventListener('click', () => this.toggleRecord());
    this.playButton.addEventListener('click', () => this.togglePlayback());
    this.exportButton.addEventListener('click', () => this.exportMix());
    this.sync();
    this.ready = this.load();
  }

  async load() {
    try {
      this.database = await openDatabase();
      this.layers = await loadLayers(this.database);
    } catch {
      this.database?.close();
      this.database = null;
      this.setStatus('Browser storage is unavailable. Export your layers before closing this page.', true);
    } finally {
      this.loading = false;
      this.renderLayers();
      this.sync();
    }
  }

  sync() {
    const recording = this.state === 'recording';
    const playing = this.state === 'playing';
    const busy = this.loading || this.state === 'saving' || this.state === 'starting-playback' || this.state === 'deleting';
    const canRecord = this.isActive();
    const audible = this.layers.some((layer) => !layer.muted && layer.gain > 0);

    this.recordButton.disabled = busy || (!canRecord && !recording);
    this.recordButton.textContent = recording ? 'Save layer' : this.state === 'saving' ? 'Saving…' : 'Record layer';
    this.recordButton.title = canRecord || recording ? '' : 'Start Live to record vocals.';
    this.recordButton.setAttribute('aria-pressed', String(recording));
    this.playButton.disabled = busy || recording || (!audible && !playing);
    this.playButton.textContent = playing ? 'Stop layers' : 'Play layers';
    this.playButton.setAttribute('aria-pressed', String(playing));
    this.exportButton.disabled = busy || !audible || recording;

    for (const removeButton of this.list.querySelectorAll('.layer-delete')) {
      removeButton.disabled = this.state !== 'idle' || this.loading;
    }

    const count = this.layers.length;
    const emptyMessage = canRecord ? 'Record your first vocal layer.' : 'Start Live to record your first vocal layer.';
    const readyMessage = count ? `${count} vocal ${count === 1 ? 'layer' : 'layers'} ready.` : emptyMessage;
    this.status.textContent = this.loading ? 'Loading vocal layers…' : this.statusMessage ?? readyMessage;
    this.status.dataset.error = String(this.statusError);
  }

  setStatus(message, error = false) {
    this.statusMessage = message;
    this.statusError = error;
    this.sync();
  }

  transportLayers(pauseBacking) {
    const backing = this.getBacking(pauseBacking);
    return backing ? [backing, ...this.layers] : this.layers;
  }

  toggleRecord() {
    if (this.state === 'recording') return this.finishTake();
    if (this.recordButton.disabled) return;

    this.stopPlayback();
    try {
      this.audio.startTake(this.transportLayers(true));
      this.state = 'recording';
      this.setStatus('Recording your processed vocal. Choose Save layer when you finish.');
    } catch (error) {
      this.setStatus(error.message || 'Could not start recording.', true);
    }
  }

  finishTake() {
    if (this.savingTake) return this.savingTake;
    this.state = 'saving';
    this.setStatus('Saving your vocal layer…');
    this.savingTake = this.saveRecording().finally(() => {
      this.state = 'idle';
      this.savingTake = null;
      this.sync();
    });
    return this.savingTake;
  }

  async saveRecording() {
    try {
      const audio = await this.audio.stopTake();
      if (!audio?.length) {
        this.setStatus('No audio captured. Try recording a longer take.', true);
        return;
      }
      const number = this.layers.reduce((highest, layer) => Math.max(highest, layer.number), 0) + 1;
      const layer = {
        id: crypto.randomUUID(),
        number,
        name: `Vocal take ${number}`,
        created: Date.now(),
        sampleRate: audio.sampleRate,
        channels: Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index).slice()),
        gain: 1,
        muted: false,
        saved: false,
      };

      if (this.database) {
        try {
          await storeTake(this.database, layer);
          layer.saved = true;
        } catch {
          this.setStatus('Could not save to browser storage. Export the take before closing this page.', true);
        }
      }
      this.layers.push(layer);
      this.renderLayers();
      if (layer.saved) {
        this.setStatus(`Saved ${layer.name}. Record another layer to sing over it.`);
      } else if (!this.database) {
        this.setStatus('Take kept for this session. Export it before closing this page.', true);
      }
    } catch (error) {
      this.setStatus(error.message || 'Could not save the vocal layer.', true);
    }
  }

  async togglePlayback() {
    if (this.state === 'playing') {
      this.stopPlayback();
      this.setStatus('Playback stopped.');
      return;
    }
    if (this.playButton.disabled) return;

    const operation = ++this.playback;
    this.state = 'starting-playback';
    this.setStatus('Starting playback…');
    try {
      await this.audio.playLayers(this.transportLayers(true), {
        onEnded: () => {
          if (operation !== this.playback) return;
          this.state = 'idle';
          this.setStatus('Playback finished.');
        },
      });
      if (operation === this.playback && this.state === 'starting-playback') {
        this.state = 'playing';
        this.setStatus('Playing your vocal layers.');
      }
    } catch (error) {
      if (operation === this.playback) {
        this.state = 'idle';
        this.setStatus(error.message || 'Could not play the vocal layers.', true);
      }
    }
  }

  stopPlayback() {
    if (this.state !== 'playing' && this.state !== 'starting-playback') return;
    this.playback++;
    this.audio.stopPlayback();
    this.state = 'idle';
  }

  async stop() {
    if (this.savingTake) return this.savingTake;
    if (this.state === 'recording') return this.finishTake();
    if (this.state === 'playing' || this.state === 'starting-playback') {
      this.stopPlayback();
      this.setStatus('Playback stopped.');
    }
  }

  async saveMix(layer) {
    if (!layer.saved) return;
    try {
      await storeMix(this.database, layer);
    } catch {
      this.setStatus('Could not save this layer’s settings for the next visit.', true);
    }
  }

  async deleteLayer(layer) {
    if (this.state !== 'idle' || !window.confirm(`Delete “${layer.name}”?`)) return;
    this.state = 'deleting';
    this.sync();
    try {
      if (layer.saved) await removeTake(this.database, layer.id);
      this.layers = this.layers.filter(({ id }) => id !== layer.id);
      this.renderLayers();
      this.setStatus(`Deleted ${layer.name}.`);
    } catch {
      this.setStatus('Could not delete this layer.', true);
    } finally {
      this.state = 'idle';
      this.sync();
    }
  }

  renderLayers() {
    if (this.layers.length === 0) {
      this.list.replaceChildren(element('li', 'layer-empty', 'Your saved takes will appear here.'));
      return;
    }

    this.list.replaceChildren(...this.layers.map((layer) => {
      const row = element('li', 'layer-row');
      const info = element('div', 'layer-info');
      const name = element('input', 'layer-name');
      const time = element('span', 'layer-time', timeLabel(duration(layer)));
      const mix = element('div', 'layer-mix');
      const mute = button('layer-mute');
      const volumeControl = element('label', 'layer-volume', 'Volume');
      const volume = document.createElement('input');
      const remove = button('layer-delete', 'Delete');

      name.type = 'text';
      name.value = layer.name;
      name.maxLength = 80;
      volume.type = 'range';
      volume.min = '0';
      volume.max = '100';
      volume.value = Math.round(layer.gain * 100);
      const updateLabels = () => {
        name.setAttribute('aria-label', `Rename ${layer.name}`);
        volume.setAttribute('aria-label', `Volume for ${layer.name}`);
        mute.textContent = layer.muted ? 'Unmute' : 'Mute';
        mute.setAttribute('aria-label', `${mute.textContent} ${layer.name}`);
        mute.setAttribute('aria-pressed', String(layer.muted));
        remove.setAttribute('aria-label', `Delete ${layer.name}`);
      };
      updateLabels();
      const updateMix = () => {
        this.audio.setLayerMix?.(layer.id, { gain: layer.gain, muted: layer.muted });
        this.sync();
      };
      name.addEventListener('change', () => {
        layer.name = name.value.trim() || layer.name;
        name.value = layer.name;
        updateLabels();
        this.saveMix(layer);
      });
      name.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') name.blur();
      });
      mute.addEventListener('click', () => {
        layer.muted = !layer.muted;
        updateLabels();
        updateMix();
        this.saveMix(layer);
      });
      volume.addEventListener('input', () => {
        layer.gain = Number(volume.value) / 100;
        updateMix();
      });
      volume.addEventListener('change', () => this.saveMix(layer));
      remove.addEventListener('click', () => this.deleteLayer(layer));

      info.append(name, time);
      volumeControl.append(volume);
      mix.append(mute, volumeControl, remove);
      row.append(info, mix);
      return row;
    }));
  }

  exportMix() {
    if (this.exportButton.disabled) return;
    try {
      const url = URL.createObjectURL(mixWave(this.transportLayers(false)));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'palm-voice-layers.wav';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      this.setStatus('Exported your vocal layers as a WAV file.');
    } catch (error) {
      this.setStatus(error instanceof RangeError ? 'The mix is too large to export as WAV.' : 'Could not export the WAV file.', true);
    }
  }
}
