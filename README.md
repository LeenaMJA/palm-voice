# Palm Voice

Palm Voice is a live vocal studio with pitch correction, layered harmonies, and tremolo. Sing into your microphone and control the effects with your hands, a mouse, or the sliders. Record takes as you go and export the mix as a WAV.

## Run locally

With Python 3.12 available, start the studio from the project folder.

```sh
python3 run.py
```

This starts the studio at [localhost:3000](http://localhost:3000/) and opens it in your browser. If that port is busy, run `python3 run.py --port 3001`. Live microphone and camera access require localhost or HTTPS.

## Play and record

- **Demo** plays a recorded vocal so you can try the effects without a microphone or camera.
- **Live** uses your microphone. Put on headphones before starting live monitoring. In **Hands** mode, spread your left thumb and index finger to blend in harmony. Pinch your right thumb and index finger to deepen the tremolo.
- **Mouse** mode works with a regular pointer or KINETIC Air Mouse. Start Air Mouse in KINETIC, then move across the pad. Right adds harmony and up adds tremolo. Focus the pad to use the arrow keys. Palm Voice only needs the microphone in Live when you select Mouse.
- Tune toward the nearest semitone in **Chromatic** mode, or choose the song’s key and scale. Adjust **Strength** while singing to hear how much correction you want.
- In Live, choose **Record layer**, then **Save layer**. Each new take starts alongside the saved takes from the beginning. You can rename, mute, and balance your layers before choosing **Export mix**. Takes stay in the browser’s storage, so export anything you want to keep outside the studio.

## Backing tracks

Load a local audio file to sing over it or include it in a mix. To remove vocals, install FFmpeg and make sure it is on your `PATH`. Set up the separator in a virtual environment.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-separation.txt
python run.py
```

**Remove vocals** downloads and caches the approximately 64 MiB MDX-Net model on first use. You can also download it in advance with `python server.py --prepare-separator`. Separation runs locally and returns an instrumental WAV.

The **Apple Music** tab supports separate playback from an Apple Music link. For catalog search in a browser, add a MusicKit developer token and sign in through Apple. Full playback also requires a subscription. The Mac app opens songs in Apple Music. Choose a local file for vocal separation or export.

## Build the Mac app

The desktop build targets macOS 13.4 or later. Use `arm64` for Apple Silicon or `x64` for Intel throughout the build. Packaging takes a matching Electron 45.6.1 macOS ZIP and uses Python 3.12 and `rcodesign`. Building the bundled FFmpeg helper also takes Zig 0.14.1, GNU Make, and unpacked FFmpeg 8.0.1 source. [Electron releases](https://github.com/electron/electron/releases) · [FFmpeg releases](https://ffmpeg.org/releases/)

```sh
bash desktop/build-macos-ffmpeg.sh arm64 /path/to/ffmpeg-8.0.1 build/ffmpeg-arm64

python3 desktop/prepare-macos-backend.py \
  --arch arm64 --output build/backend-arm64 --cache build/cache \
  --ffmpeg build/ffmpeg-arm64/ffmpeg --ffmpeg-source /path/to/ffmpeg-8.0.1

python3 desktop/build_macos.py \
  --arch arm64 --electron-zip /path/to/electron-v45.6.1-darwin-arm64.zip \
  --backend build/backend-arm64 --output build/Palm-Voice-Mac-arm64.zip --signer rcodesign
```

For a desktop development session with Electron already installed, run `electron desktop`.

## Credits

- The recorded demo vocal is from VocalSet and uses the CC BY 4.0 license. [Source and edits](media/README.md)
- Hand tracking uses MediaPipe Tasks Vision and the Hand Landmarker model. [Upstream files and license](vendor/README.md)
- Vocal removal uses the UVR MDX-Net Inst HQ 3 model. [Model release](https://github.com/TRvlvr/model_repo/releases/tag/all_public_uvr_models)
