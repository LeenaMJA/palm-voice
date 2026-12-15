#!/usr/bin/env python3
"""Package Palm Voice with the official Electron runtime and a prepared backend."""

import argparse
import hashlib
import json
from pathlib import Path
import plistlib
from shutil import copy2, copytree
import subprocess
from tempfile import TemporaryDirectory

DESKTOP = Path(__file__).resolve().parent
STUDIO = DESKTOP.parent
BUNDLE_ID = "com.palmvoice.studio"
ELECTRON_HASHES = {
    "arm64": "dc75a922132e76691ab5fbbbd35c57faf0f584752ceb047cdb1cd207b3711eec",
    "x64": "038b5d278513e9044f99d6848cb6fbe1fdf86665fc6ac620e4f08e8956130352",
}
STUDIO_FILES = (
    "README.md",
    "index.html",
    "studio.css",
    "studio.js",
    "audio.js",
    "pitch-correction.js",
    "pitch-worklet.js",
    "visuals.js",
    "tracking.js",
    "layers.js",
    "backing.js",
    "apple-music.js",
    "server.py",
    "requirements-separation.txt",
)


def check_archive(archive, arch):
    with archive.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    if digest != ELECTRON_HASHES[arch]:
        raise ValueError("Electron v45.6.1 archive checksum does not match the selected architecture.")


def configure_bundle(bundle):
    contents = bundle / "Contents"
    version = json.loads((DESKTOP / "package.json").read_text())["version"]
    config_path = contents / "Info.plist"
    with config_path.open("rb") as config:
        values = plistlib.load(config)
    values.update({
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleName": "Palm Voice",
        "CFBundleDisplayName": "Palm Voice",
        "CFBundleIconFile": "palm-voice.icns",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "LSMinimumSystemVersion": "13.4",
        "NSCameraUsageDescription": "Palm Voice tracks your hand gestures to control vocal effects.",
        "NSMicrophoneUsageDescription": "Palm Voice monitors and records your singing.",
    })
    with config_path.open("wb") as config:
        plistlib.dump(values, config)
    for helper in (contents / "Frameworks").glob("*.app/Contents/Info.plist"):
        with helper.open("rb") as config:
            values = plistlib.load(config)
        values["CFBundleIdentifier"] = values["CFBundleIdentifier"].replace("com.github.Electron", BUNDLE_ID, 1)
        with helper.open("wb") as config:
            plistlib.dump(values, config)


def add_application(bundle, backend):
    resources = bundle / "Contents" / "Resources"
    (resources / "default_app.asar").unlink(missing_ok=True)
    app = resources / "app"
    studio = app / "studio"
    studio.mkdir(parents=True)
    for name in ("main.cjs", "preload.cjs", "package.json"):
        copy2(DESKTOP / name, app)
    copy2(DESKTOP / "palm-voice.icns", resources)
    for name in STUDIO_FILES:
        copy2(STUDIO / name, studio)
    for name in ("media", "vendor"):
        copytree(STUDIO / name, studio / name, symlinks=True)
    copytree(backend, resources / "backend", symlinks=True)


def build(args):
    check_archive(args.electron_zip, args.arch)
    if not (args.backend / "python" / "bin" / "python3.12").is_file():
        raise ValueError("The backend must include its relocatable python/bin/python3.12 runtime.")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="palm-macos-") as directory:
        stage = Path(directory)
        subprocess.run(["unzip", "-q", str(args.electron_zip), "-d", str(stage)], check=True)
        bundle = stage / "Palm Voice.app"
        (stage / "Electron.app").rename(bundle)
        configure_bundle(bundle)
        add_application(bundle, args.backend)
        for license_name in ("LICENSE", "LICENSES.chromium.html"):
            license_file = stage / license_name
            if license_file.is_file():
                copy2(license_file, bundle / "Contents" / "Resources" / license_name)
        subprocess.run([args.signer, "sign", str(bundle)], check=True)
        # Preserve framework and runtime symlinks in the archive.
        candidate = stage / "Palm Voice.zip"
        subprocess.run(["zip", "-q", "-y", "-r", str(candidate), bundle.name], cwd=stage, check=True)
        subprocess.run(["unzip", "-tq", str(candidate)], check=True)
        copy2(candidate, args.output)
    print(args.output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=tuple(ELECTRON_HASHES), required=True)
    parser.add_argument("--electron-zip", type=Path, required=True)
    parser.add_argument("--backend", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--signer", default="rcodesign")
    build(parser.parse_args())


if __name__ == "__main__":
    main()
