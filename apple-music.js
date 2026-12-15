const SDK_URL = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';
const INSTRUMENTAL_LABEL = /\b(?:instrumental|karaoke|backing track|minus one|no vocals)\b/i;
let sdkRequest;

export function parseAppleMusicLink(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://music.apple.com' && !url.username && !url.password &&
        /^\/[a-z]{2}\/(song|album|playlist)\//i.test(url.pathname)) {
      return url;
    }
  } catch {
    // The input is not a URL.
  }
  return null;
}

function loadMusicKit() {
  if (globalThis.MusicKit?.configure) return Promise.resolve(globalThis.MusicKit);
  if (!sdkRequest) {
    sdkRequest = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = SDK_URL;
      script.async = true;
      script.addEventListener('load', () => {
        if (globalThis.MusicKit?.configure) resolve(globalThis.MusicKit);
        else reject(new Error('Apple MusicKit did not initialize.'));
      }, { once: true });
      script.addEventListener('error', () => {
        script.remove();
        reject(new Error('Could not load Apple MusicKit. Check your network connection.'));
      }, { once: true });
      document.head.append(script);
    }).catch(error => {
      sdkRequest = null;
      throw error;
    });
  }
  return sdkRequest;
}

export class AppleMusic {
  #onStatus;
  #instance;
  #configureRequest;
  #songId = null;
  #volume = 0.55;

  constructor(onStatus = () => {}) {
    this.#onStatus = onStatus;
  }

  get status() {
    return {
      configured: Boolean(this.#instance),
      connected: Boolean(this.#instance?.isAuthorized),
      playing: Boolean(this.#instance?.isPlaying),
      songId: this.#songId,
    };
  }

  configure(developerToken) {
    if (this.#instance) return Promise.resolve(this.status);
    if (this.#configureRequest) return this.#configureRequest;

    const token = developerToken.trim();
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      return Promise.reject(new Error('Enter a signed MusicKit developer token.'));
    }

    this.#configureRequest = this.#initialize(token).finally(() => {
      this.#configureRequest = null;
    });
    return this.#configureRequest;
  }

  async #initialize(token) {
    const sdk = await loadMusicKit();
    let instance;
    try {
      instance = await sdk.configure({
        developerToken: token,
        app: { name: 'Palm Voice', build: '1.0.0' },
      });
    } catch {
      throw new Error('MusicKit could not start. Check that your developer token is current and valid for this site.');
    }

    this.#instance = instance;
    instance.volume = this.#volume;
    if (sdk.PlaybackMode?.FULL_PLAYBACK_ONLY !== undefined) {
      instance.playbackMode = sdk.PlaybackMode.FULL_PLAYBACK_ONLY;
    }
    for (const eventName of ['authorizationStatusDidChange', 'playbackStateDidChange']) {
      const event = sdk.Events?.[eventName];
      if (event) instance.addEventListener(event, () => this.#publish());
    }
    return this.#publish();
  }

  async connect() {
    const instance = this.#requireInstance();
    if (!instance.isAuthorized) {
      try {
        await instance.authorize();
      } catch {
        throw new Error('Apple Music authorization could not complete. Allow the sign-in popup and try again.');
      }
    }
    if (!instance.isAuthorized) throw new Error('Finish signing in to your Apple Music account.');
    return this.#publish();
  }

  async disconnect() {
    const instance = this.#requireInstance();
    try {
      if (instance.isPlaying) await instance.pause();
      if (instance.isAuthorized) await instance.unauthorize();
    } catch {
      throw new Error('Apple Music could not disconnect. Close this page to stop playback.');
    }
    this.#songId = null;
    return this.#publish();
  }

  async search(query, { instrumentalsOnly = false } = {}) {
    const instance = this.#requireConnection();
    const term = query.trim();
    if (!term) return [];
    const searchTerm = instrumentalsOnly && !INSTRUMENTAL_LABEL.test(term) ? `${term} instrumental` : term;
    const storefront = String(instance.storefrontId ?? '').toLowerCase();
    if (!/^[a-z]{2}$/.test(storefront)) throw new Error('Apple Music could not confirm your account’s catalog region.');

    let response;
    try {
      response = await instance.api.music(`/v1/catalog/${storefront}/search`, {
        term: searchTerm,
        types: 'songs',
        limit: instrumentalsOnly ? 25 : 12,
      });
    } catch {
      throw new Error('The Apple Music catalog search failed. Check your connection and developer token.');
    }

    const songs = response?.data?.results?.songs?.data ?? [];
    return songs
      .filter(song => song.id && song.attributes?.name)
      .map(({ id, attributes }) => {
        const { name: title, artistName: artist, albumName: album, durationInMillis: durationMs } = attributes;
        const url = parseAppleMusicLink(attributes.url)?.href ??
          (/^\d+$/.test(id) ? `https://music.apple.com/${storefront}/song/${id}` : null);
        return { id, title, artist, album, durationMs, url };
      })
      .filter(song => !instrumentalsOnly || INSTRUMENTAL_LABEL.test(`${song.title} ${song.album ?? ''}`))
      .slice(0, 12);
  }

  async play(songId) {
    const instance = this.#requireConnection();
    if (typeof songId !== 'string' || !songId) throw new Error('Choose a catalog track to play.');
    try {
      if (songId === this.#songId) await instance.play();
      else await instance.setQueue({ song: songId, startPlaying: true });
    } catch {
      throw new Error('Apple Music could not play this track. Confirm your subscription and try a supported browser.');
    }
    this.#songId = songId;
    return this.#publish();
  }

  async pause() {
    const instance = this.#requireInstance();
    if (this.#songId) await instance.pause();
    return this.#publish();
  }

  setVolume(volume) {
    if (!Number.isFinite(volume)) return;
    this.#volume = Math.min(1, Math.max(0, volume));
    if (this.#instance) this.#instance.volume = this.#volume;
  }

  #requireInstance() {
    if (!this.#instance) throw new Error('Set up MusicKit with your developer token first.');
    return this.#instance;
  }

  #requireConnection() {
    const instance = this.#requireInstance();
    if (!instance.isAuthorized) throw new Error('Connect to Apple Music first.');
    return instance;
  }

  #publish() {
    const status = this.status;
    this.#onStatus(status);
    return status;
  }
}
