#!/usr/bin/env python3
"""Stage a relocatable, cross-platform-built macOS separation backend."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import struct
import tarfile
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile

PYTHON_RELEASE = "20261201"
PYTHON_VERSION = "3.12.16"
PYTHON_SOURCE = f"https://github.com/astral-sh/python-build-standalone/releases/download/{PYTHON_RELEASE}"
PYTHON_FILES = {
    "arm64": ("aarch64", "36a3944fac60849b70a557f7b3ae6bbe71ffd8776a903b836e9517067de83f65"),
    "x64": ("x86_64", "67787e702e1deee0e5b718668371b122ae3df669298890c47a5a1b03874b1607"),
}

ONNX_VERSION = "1.23.2"
NUMPY_VERSION = "2.2.6"
ARCHITECTURE_WHEELS = {
    "arm64": [
        ("onnxruntime", ONNX_VERSION, "onnxruntime-1.23.2-cp312-cp312-macosx_13_0_arm64.whl",
         "b8f029a6b98d3cf5be564d52802bb50a8489ab73409fa9db0bf583eabb7c2321"),
        ("numpy", NUMPY_VERSION, "numpy-2.2.6-cp312-cp312-macosx_11_0_arm64.whl",
         "de749064336d37e340f640b05f24e9e3dd678c57318c7289d222a8a2f543e90c"),
    ],
    "x64": [
        ("onnxruntime", ONNX_VERSION, "onnxruntime-1.23.2-cp312-cp312-macosx_13_0_x86_64.whl",
         "218295a8acae83905f6f1aed8cacb8e3eb3bd7513a13fe4ba3b2664a19fc4a6b"),
        ("numpy", NUMPY_VERSION, "numpy-2.2.6-cp312-cp312-macosx_10_13_x86_64.whl",
         "41c5a21f4a04fa86436124d388f6ed60a9343a6f767fced1a8a71c3fbca038ff"),
    ],
}
COMMON_WHEELS = [
    ("certifi", "2026.2.25", "certifi-2026.2.25-py3-none-any.whl",
     "027692e4402ad994f1c42e52a4997a9763c646b73e4096e4d5d6db8af1d6f0fa"),
    ("coloredlogs", "15.0.1", "coloredlogs-15.0.1-py2.py3-none-any.whl",
     "612ee75c546f53e92e70049c9dbfcc18c935a2b9a53b66085ce9ef6a6e5c0934"),
    ("humanfriendly", "10.0", "humanfriendly-10.0-py2.py3-none-any.whl",
     "1697e1a8a8f550fd43c2865cd84542fc175a61dcb779b6fee18cf6b6ccba1477"),
    ("flatbuffers", "25.12.19", "flatbuffers-25.12.19-py2.py3-none-any.whl",
     "7634f50c427838bb021c2d66a3d1168e9d199b0607e6329399f04846d42e20b4"),
    ("packaging", "25.0", "packaging-25.0-py3-none-any.whl",
     "29572ef2b1f17581046b3a2227d5c611fb25ec70ca1ba8554b24b0e69331a484"),
    ("protobuf", "6.33.6", "protobuf-6.33.6-cp39-abi3-macosx_10_9_universal2.whl",
     "9720e6961b251bde64edab7d500725a2af5280f3f4c87e57c0208376aa8c3a"),
    ("sympy", "1.14.0", "sympy-1.14.0-py3-none-any.whl",
     "e091cc3e99d2141a0ba2847328f5479b05d94a6635cb96148ccb3f34671bd8f5"),
    ("mpmath", "1.3.0", "mpmath-1.3.0-py3-none-any.whl",
     "a0b2b9fe80bbcd81a6647ff13108738cfb482d481d826cc0e02f5b35e5c88d2c"),
]

FFMPEG_VERSION = "8.0.1"
FFMPEG_SHA256 = "05ee0b03119b45c0bdb4df654b96802e909e0a752f72e4fe3794f487229e5a41"
MACHO_CPU = {"arm64": 0x0100000C, "x64": 0x01000007}


@dataclass(frozen=True)
class Asset:
    filename: str
    url: str
    sha256: str


def digest(path):
    with path.open("rb") as content:
        return hashlib.file_digest(content, "sha256").hexdigest()


def download(asset, cache):
    path = cache / asset.filename
    if path.is_file() and digest(path) == asset.sha256:
        return path
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as output:
        staging = Path(output.name)
    try:
        with urlopen(asset.url, timeout=40) as response, staging.open("wb") as stream:
            shutil.copyfileobj(response, stream)
        if digest(staging) != asset.sha256:
            raise ValueError(f"Digest mismatch for {asset.filename}")
        staging.replace(path)
    finally:
        staging.unlink(missing_ok=True)
    return path


def fetch_wheel(descriptor, cache):
    package, version, filename, expected_digest = descriptor
    cached = cache / filename
    if cached.is_file() and digest(cached) == expected_digest:
        return cached
    with urlopen(f"https://pypi.org/pypi/{package}/{version}/json", timeout=15) as content:
        release = json.load(content)
    for candidate in release["urls"]:
        if candidate["filename"] == filename and candidate["digests"]["sha256"] == expected_digest:
            return download(Asset(filename, candidate["url"], expected_digest), cache)
    raise ValueError(f"Unable to verify the pinned wheel {filename}")


def install_wheel(wheel, site_packages):
    with ZipFile(wheel) as archive:
        for member in archive.infolist():
            if member.is_dir():
                continue
            parts = PurePosixPath(member.filename).parts
            if not parts or "/" in parts or ".." in parts:
                raise ValueError(f"Invalid path in wheel {wheel.name}")
            if parts[0].endswith(".data"):
                if len(parts) < 3 or parts[1] not in {"purelib", "platlib"}:
                    continue
                parts = parts[2:]
            path = site_packages.joinpath(*parts)
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(member) as raw, path.open("wb") as output:
                shutil.copyfileobj(raw, output)
            if member.external_attr >> 16 & 0o111:
                path.chmod(0o755)


def macho_architectures(path):
    with path.open("rb") as stream:
        header = stream.read(8)
        magic = header[:4]
        if magic == b"\xcf\xfa\xed\xfe":
            return {struct.unpack_from("<I", header, 4)[0]}
        if magic in {b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"}:
            size = 32 if magic[-1] == 0xBF else 20
            return {
                struct.unpack_from(">I", stream.read(size))[0]
                for _ in range(struct.unpack_from(">I", header, 4)[0])
            }
    return set()


def assert_runtime_architecture(staging, architecture):
    cpu = MACHO_CPU[architecture]
    python = staging / "python" / "bin" / "python3.12"
    site_packages = staging / "python" / "lib" / "python3.12" / "site-packages"
    extensions = [
        *site_packages.glob("numpy/_core/_multiarray_umath.*.so"),
        *site_packages.glob("onnxruntime/capi/onnxruntime_pybind11_state.so"),
        *site_packages.glob("google/_upb/_message.abi3.so"),
    ]
    if len(extensions) != 3:
        raise ValueError("The runtime is missing a compiled NumPy, ONNX Runtime or protobuf extension.")
    for required in [python, *extensions]:
        if cpu not in macho_architectures(required):
            raise ValueError(f"{required} has the wrong macOS architecture")


def stage_python(arch, output, cache):
    python_arch, python_sha = PYTHON_FILES[arch]
    name = f"cpython-{PYTHON_VERSION}+{PYTHON_RELEASE}-{python_arch}-apple-darwin-install_only_stripped.tar.gz"
    python_asset = Asset(name, f"{PYTHON_SOURCE}/{name.replace('+', '%2B')}", python_sha)
    wheels = ARCHITECTURE_WHEELS[arch] + COMMON_WHEELS
    with ThreadPoolExecutor(max_workers=8) as pool:
        runtime_future = pool.submit(download, python_asset, cache)
        wheel_futures = [pool.submit(fetch_wheel, descriptor, cache) for descriptor in wheels]
        with tarfile.open(runtime_future.result()) as archive:
            archive.extractall(output, filter="data")
        site_packages = output / "python" / "lib" / "python3.12" / "site-packages"
        for future in wheel_futures:
            install_wheel(future.result(), site_packages)
    assert_runtime_architecture(output, arch)


def install_ffmpeg(args):
    if MACHO_CPU[args.arch] not in macho_architectures(args.ffmpeg):
        raise ValueError(f"{args.ffmpeg} has the wrong macOS architecture")
    source_archive = args.ffmpeg_source.parent / f"ffmpeg-{FFMPEG_VERSION}.tar.xz"
    if digest(source_archive) != FFMPEG_SHA256:
        raise ValueError(f"Unexpected checksum for {source_archive}")
    binary_dir = args.output / "bin"
    binary_dir.mkdir(exist_ok=True)
    path = binary_dir / "ffmpeg"
    shutil.copyfile(args.ffmpeg, path)
    path.chmod(0o755)
    notices_dir = args.output / "licenses"
    notices_dir.mkdir(exist_ok=True)
    for filename in ("COPYING.LGPLv2.1", "LICENSE.md"):
        shutil.copyfile(args.ffmpeg_source / filename, notices_dir / f"ffmpeg-{filename}")
    shutil.copyfile(source_archive, notices_dir / "ffmpeg-source.tar.xz")
    shutil.copyfile(Path(__file__).with_name("build-macos-ffmpeg.sh"), notices_dir / "build-macos-ffmpeg.sh")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", required=True, choices=PYTHON_FILES)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--ffmpeg", type=Path, help="Attach the matching redistributable FFmpeg build.")
    parser.add_argument("--ffmpeg-source", type=Path, help="Path to unpacked FFmpeg source for license files.")
    args = parser.parse_args()
    if bool(args.ffmpeg) != bool(args.ffmpeg_source):
        parser.error("--ffmpeg and --ffmpeg-source must be supplied together")
    args.cache.mkdir(parents=True, exist_ok=True)
    args.output.mkdir(parents=True, exist_ok=True)
    if not (args.output / "python").exists():
        stage_python(args.arch, args.output, args.cache)
    else:
        assert_runtime_architecture(args.output, args.arch)
    if args.ffmpeg:
        install_ffmpeg(args)
    (args.output / "THIRD-PARTY-NOTICES.txt").write_text(
        f"Palm Voice macOS backing-track separator resources ({args.arch})\n\n"
        f"CPython {PYTHON_VERSION}, distributed by Astral under the applicable CPython and bundled licenses.\n"
        "https://github.com/astral-sh/python-build-standalone\n"
        "License files are retained in the platform-specific Python runtime.\n\n"
        f"NumPy {NUMPY_VERSION}, ONNX Runtime {ONNX_VERSION} and their dependencies are sourced from PyPI.\n"
        "License files are included in Python's site-packages distribution metadata.\n\n"
        f"FFmpeg {FFMPEG_VERSION} is used as a separate process under LGPL v2.1 or later.\n"
        "The matching FFmpeg source and license are bundled in licenses/.\n"
        f"https://ffmpeg.org/releases/ffmpeg-{FFMPEG_VERSION}.tar.xz\n",
        encoding="utf-8",
    )
    print(args.output)


if __name__ == "__main__":
    main()
