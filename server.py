#!/usr/bin/env python3
"""Serve Palm Voice and separate backing tracks from user-supplied audio."""

import argparse
from dataclasses import dataclass
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
from urllib.error import URLError
from urllib.request import urlopen
from uuid import uuid4
import wave
import webbrowser

APP_ROOT = Path(__file__).resolve().parent
MODEL_NAME = "UVR-MDX-NET-Inst_HQ_3.onnx"
MODEL_SHA256 = "317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc"
MODEL_URL = f"https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/{MODEL_NAME}"
MODEL_SIZE = 66_759_214
SAMPLE_RATE = 44_100
MAX_BYTES = 64 * 1024 * 1024
MAX_SECONDS = 360
JOB_EXPIRY_SECONDS = 15 * 60
# Limit demuxers to audio containers so uploads can't open playlists or external streams.
AUDIO_FORMATS = "aac,ac3,aiff,alac,amr,ape,asf,au,caf,eac3,flac,matroska,mov,mp3,ogg,tta,w64,wav,wv"


class SeparationError(Exception):
    pass


def model_path():
    cache_root = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
    settings = os.environ.get("PALM_VOICE_MODEL_DIR", cache_root / "palm-voice")
    return Path(settings).expanduser() / MODEL_NAME


def check_dependencies():
    if not shutil.which("ffmpeg"):
        return "Install FFmpeg to enable audio separation."
    if any(importlib.util.find_spec(name) is None for name in ("numpy", "onnxruntime")):
        return "Install requirements-separation.txt to enable audio separation."
    return None


def verified_model(path):
    if not path.is_file() or path.stat().st_size != MODEL_SIZE:
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == MODEL_SHA256


def cache_model():
    path = model_path()
    if verified_model(path):
        return path

    part = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
            part = Path(output.name)
            with urlopen(MODEL_URL, timeout=30) as response:
                remaining = MODEL_SIZE + 1
                while remaining > 0:
                    block = response.read(min(remaining, 1024 * 1024))
                    if not block:
                        break
                    output.write(block)
                    remaining -= len(block)
        if not verified_model(part):
            raise SeparationError("The separation model download failed its integrity check.")
        part.replace(path)
        return path
    except (URLError, OSError) as exc:
        raise SeparationError("Could not cache the separation model. Check network access and try again.") from exc
    finally:
        if part is not None:
            part.unlink(missing_ok=True)


class Separator:
    """MDX-Net instrumental inference using 44.1 kHz stereo STFT chunks."""

    fft_size = 6144
    hop = 1024
    time_bins = 256
    freq_bins = 3072

    def __init__(self):
        import numpy as np
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = min(os.cpu_count() or 2, 4)
        options.inter_op_num_threads = 1
        self.model = ort.InferenceSession(str(cache_model()), sess_options=options, providers=["CPUExecutionProvider"])
        self.input_name = self.model.get_inputs()[0].name
        self.np = np
        self.window = np.hanning(self.fft_size + 1)[:-1].astype(np.float32)
        self.trim = self.fft_size // 2
        self.chunk = self.hop * (self.time_bins - 1)
        self.inverse_gain = np.zeros(self.chunk + self.fft_size, dtype=np.float32)
        for frame in range(self.time_bins):
            start = frame * self.hop
            self.inverse_gain[start:start + self.fft_size] += self.window ** 2

    def infer_chunk(self, samples):
        np = self.np
        padded = np.pad(samples, ((0, 0), (self.trim, self.trim)), mode="reflect")
        frames = np.lib.stride_tricks.sliding_window_view(padded, self.fft_size, axis=-1)[:, ::self.hop]
        spectrum = np.fft.rfft(frames * self.window, axis=-1).transpose(0, 2, 1)[:, :self.freq_bins]

        # The model expects left-real, left-imaginary, right-real, right-imaginary.
        channels = np.stack((spectrum.real, spectrum.imag), axis=1).reshape(1, 4, self.freq_bins, self.time_bins)
        channels[:, :, :3] = 0
        stem = self.model.run(None, {self.input_name: channels})[0].reshape(2, 2, self.freq_bins, self.time_bins)
        complex_stem = stem[:, 0] + 1j * stem[:, 1]
        frames = np.fft.irfft(complex_stem.transpose(0, 2, 1), n=self.fft_size)

        signal = np.zeros((2, self.chunk + self.fft_size), dtype=np.float32)
        for frame, samples in enumerate(frames.transpose(1, 0, 2)):
            start = frame * self.hop
            signal[:, start:start + self.fft_size] += samples * self.window
        center = slice(self.trim, self.trim + self.chunk)
        return signal[:, center] / self.inverse_gain[center]

    def process(self, audio, report_progress=lambda _progress: None):
        np = self.np
        source = np.frombuffer(audio, dtype="<f4").reshape(-1, 2).T
        length = source.shape[-1]
        overlap = self.chunk // 5
        step = self.chunk - overlap
        last_start = (length + overlap - 1) // step * step
        padding = last_start + self.chunk - length - overlap
        source = np.pad(source, ((0, 0), (overlap, padding)))
        stems = np.zeros_like(source)
        weight = np.ones((self.chunk,), dtype=np.float32)
        weight[:overlap] = np.linspace(0, 1, overlap, endpoint=False, dtype=np.float32)
        weight[-overlap:] = 1 - weight[:overlap]

        total_chunks = last_start // step + 1
        for index, start in enumerate(range(0, last_start + 1, step), start=1):
            chunk = source[:, start:start + self.chunk]
            stems[:, start:start + self.chunk] += self.infer_chunk(chunk) * weight
            report_progress(index / total_chunks)

        instrumental = stems[:, overlap:overlap + length]
        peak = float(np.max(np.abs(instrumental)))
        if peak > 0.99:
            instrumental *= 0.99 / peak
        samples = np.round(instrumental.T * 32767).astype("<i2")
        result = io.BytesIO()
        with wave.open(result, "wb") as output:
            output.setnchannels(2)
            output.setsampwidth(2)
            output.setframerate(SAMPLE_RATE)
            output.writeframes(samples.tobytes())
        return result.getvalue()


def decode_audio(path):
    command = [
        "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
        "-format_whitelist", AUDIO_FORMATS, "-threads", "2", "-i", str(path),
        "-map", "0:a:0", "-t", str(MAX_SECONDS + 1), "-vn", "-sn", "-dn",
        "-ac", "2", "-ar", str(SAMPLE_RATE), "-f", "f32le", "pipe:1",
    ]
    try:
        result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45, check=False)
    except subprocess.TimeoutExpired as exc:
        raise SeparationError("The audio file took too long to decode.") from exc
    if result.returncode or len(result.stdout) < 8:
        raise SeparationError("Could not decode this file. Try an MP3, WAV, FLAC, M4A or Ogg audio file.")
    if len(result.stdout) > MAX_SECONDS * SAMPLE_RATE * 2 * 4:
        raise SeparationError(f"Choose an audio file no longer than {MAX_SECONDS // 60} minutes.")
    return result.stdout


@dataclass
class SeparationJob:
    directory: tempfile.TemporaryDirectory
    progress: float = 0
    complete: bool = False
    error: str | None = None
    error_status: int = 500

    def file(self, name):
        return Path(self.directory.name) / name

    def report_progress(self, progress):
        self.progress = progress


class StudioHandler(SimpleHTTPRequestHandler):
    separation_lock = threading.Lock()
    separator = None
    jobs = {}
    jobs_lock = threading.Lock()

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(APP_ROOT), **kwargs)

    def setup(self):
        super().setup()
        self.connection.settimeout(25)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def send_json(self, status, data):
        encoded = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        if self.path.startswith("/api/separation/"):
            return self.read_job(self.path.removeprefix("/api/separation/"))
        if self.path != "/api/separation":
            return super().do_GET()
        reason = check_dependencies()
        self.send_json(200, {
            "available": reason is None, "reason": reason, "maxBytes": MAX_BYTES, "maxSeconds": MAX_SECONDS,
        })

    def do_POST(self):
        if self.path != "/api/separate":
            self.send_error(404)
            return
        reason = check_dependencies()
        if reason:
            self.send_json(503, {"error": reason})
            return
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            self.send_json(403, {"error": "Send audio from the Palm Voice studio."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not 0 < length <= MAX_BYTES:
            self.send_json(413, {"error": "Choose a nonempty audio file under 64 MB."})
            return
        if not self.separation_lock.acquire(blocking=False):
            try:
                self.read_upload(length)
            except (OSError, SeparationError):
                return
            self.send_json(429, {"error": "Another track is being separated. Try again after it finishes."})
            return

        job = None
        try:
            job = SeparationJob(tempfile.TemporaryDirectory(prefix="palm-voice-"))
            with job.file("audio").open("wb") as stream:
                self.read_upload(length, stream)
        except (OSError, SeparationError) as exc:
            self.separation_lock.release()
            if job is not None:
                job.directory.cleanup()
            self.log_error("Audio upload failed: %s", exc)
            self.send_json(400, {"error": "The audio upload was incomplete. Try again."})
            return

        if "respond-async" in self.headers.get("Prefer", ""):
            job_id = uuid4().hex
            with self.jobs_lock:
                self.jobs[job_id] = job
            threading.Thread(target=self.run_job, args=(job, job_id), daemon=True).start()
            self.send_json(202, {"jobId": job_id, "progress": 0})
            return

        self.run_job(job)
        try:
            self.send_job_result(job)
        finally:
            job.directory.cleanup()

    def read_upload(self, remaining, stream=None):
        while remaining:
            block = self.rfile.read(min(remaining, 1024 * 1024))
            if not block:
                raise SeparationError("The audio upload was incomplete.")
            if stream is not None:
                stream.write(block)
            remaining -= len(block)

    def run_job(self, job, job_id=None):
        path = job.file("audio")
        try:
            audio = decode_audio(path)
            cls = type(self)
            if cls.separator is None:
                cls.separator = Separator()
            output = cls.separator.process(audio, job.report_progress)
            job.file("instrumental.wav").write_bytes(output)
        except SeparationError as exc:
            job.error = str(exc)
            job.error_status = 422
        except Exception as exc:
            self.log_error("Separation failed: %s", exc)
            job.error = "Separation failed. Try again with a shorter audio file."
        finally:
            self.separation_lock.release()
            path.unlink(missing_ok=True)
            job.complete = True
            if job_id:
                timer = threading.Timer(JOB_EXPIRY_SECONDS, self.expire_job, args=(job_id,))
                timer.daemon = True
                timer.start()

    def expire_job(self, job_id):
        with self.jobs_lock:
            job = self.jobs.pop(job_id)
        job.directory.cleanup()

    def read_job(self, job_id):
        with self.jobs_lock:
            job = self.jobs.get(job_id)
        if job is None:
            self.send_json(404, {"error": "This separation result expired or no longer exists."})
        elif not job.complete:
            self.send_json(202, {"jobId": job_id, "progress": job.progress})
        else:
            self.send_job_result(job)

    def send_job_result(self, job):
        if job.error:
            self.send_json(job.error_status, {"error": job.error})
            return
        try:
            stream = job.file("instrumental.wav").open("rb")
        except FileNotFoundError:
            self.send_json(404, {"error": "This separation result expired or no longer exists."})
            return
        with stream:
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Disposition", 'attachment; filename="instrumental.wav"')
            self.send_header("Content-Length", str(os.fstat(stream.fileno()).st_size))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            shutil.copyfileobj(stream, self.wfile)


def stop_when_parent_closes(server):
    sys.stdin.buffer.read()
    server.shutdown()


def main(*, open_browser=False):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=3000)
    parser.add_argument("--browser", action=argparse.BooleanOptionalAction, default=open_browser,
                        help="Open the studio in your default browser.")
    parser.add_argument("--prepare-separator", action="store_true", help="Cache the instrumental model and exit.")
    parser.add_argument("--watch-parent", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.prepare_separator:
        try:
            print(cache_model())
        except SeparationError as exc:
            parser.exit(status=1, message=f"{exc}\n")
        return
    try:
        server = ThreadingHTTPServer((args.host, args.port), StudioHandler)
    except OSError as exc:
        parser.exit(status=1, message=f"Could not start Palm Voice on port {args.port} ({exc}). Try --port 3001.\n")

    with server:
        browser_host = "localhost" if args.host in ("127.0.0.1", "0.0.0.0") else args.host
        url = f"http://{browser_host}:{server.server_port}/"
        print(f"Palm Voice is running at {url}   Press Ctrl+C to stop.", flush=True)
        if args.watch_parent:
            threading.Thread(target=stop_when_parent_closes, args=(server,), daemon=True).start()
        if args.browser:
            threading.Thread(target=webbrowser.open_new_tab, args=(url,), daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
