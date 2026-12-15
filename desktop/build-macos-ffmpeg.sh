#!/usr/bin/env bash
# Build the audio-only LGPL FFmpeg helper for Palm Voice. Requires Zig 0.14.1 and GNU Make.
set -euo pipefail

if [[ $# != 3 ]]; then
  printf 'Usage: %s arm64|x64 <unpacked-ffmpeg-source> <build-directory>\n' "$0" >&2
  exit 2
fi

signing_flags=()
case "$1" in
  arm64) ffmpeg_arch=arm64; target=aarch64-macos.13.0 ;;
  x64)
    ffmpeg_arch=x86_64
    target=x86_64-macos.13.0
    signing_flags=(--extra-ldflags=-Wl,-headerpad,0x1000)
    ;;
  *) printf 'Choose arm64 or x64.\n' >&2; exit 2 ;;
esac

source_dir="$(cd "$2" && pwd)"
mkdir -p "$3"
build_dir="$(cd "$3" && pwd)"
tool_dir="$(mktemp -d /tmp/palm-ffmpeg-tools.XXXXXX)"
trap 'rm -r "$tool_dir"' EXIT

export PALM_FFMPEG_ZIG="$(command -v "${ZIG:-zig}")"
export PALM_FFMPEG_TARGET="$target"
export ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE_DIR:-$build_dir/.zig-global-cache}"
export ZIG_LOCAL_CACHE_DIR="$build_dir/.zig-cache"

cat > "$tool_dir/zig-tool" <<'ZIG_TOOL'
#!/usr/bin/env bash
set -euo pipefail
tool="${0##*/}"
if [[ $tool != cc && $tool != c++ ]]; then
  exec "$PALM_FFMPEG_ZIG" "$tool" "$@"
fi
args=()
for arg in "$@"; do
  # Zig already uses dynamic linking and native library search on Darwin.
  if [[ $arg != -Wl,-dynamic,-search_paths_first ]]; then
    args+=("$arg")
  fi
done
exec "$PALM_FFMPEG_ZIG" "$tool" -target "$PALM_FFMPEG_TARGET" "${args[@]}"
ZIG_TOOL
chmod +x "$tool_dir/zig-tool"
for tool in cc c++ ar ranlib; do ln -s zig-tool "$tool_dir/$tool"; done

cd "$build_dir"
"$source_dir/configure" \
  --arch="$ffmpeg_arch" --target-os=darwin --enable-cross-compile \
  --cc="$tool_dir/cc" --cxx="$tool_dir/c++" --ar="$tool_dir/ar" --ranlib="$tool_dir/ranlib" --nm=true \
  "${signing_flags[@]}" \
  --disable-autodetect --disable-doc --disable-network --disable-debug \
  --disable-stripping --disable-asm --disable-everything --enable-ffmpeg \
  --disable-ffplay --disable-ffprobe --disable-avdevice --disable-swscale \
  --enable-protocol=file,pipe \
  --enable-demuxer=aac,ac3,aiff,amr,ape,asf,au,caf,eac3,flac,matroska,mov,mp3,ogg,tta,w64,wav,wv \
  --enable-decoder=aac,aac_fixed,aac_latm,ac3,alac,amrnb,amrwb,ape,eac3,flac,mp3,opus,vorbis,tta,wavpack,wmav1,wmav2,pcm_alaw,pcm_mulaw,pcm_f32be,pcm_f32le,pcm_f64be,pcm_f64le,pcm_s8,pcm_s16be,pcm_s16le,pcm_s24be,pcm_s24le,pcm_s32be,pcm_s32le,pcm_u8,adpcm_ima_wav,adpcm_ms \
  --enable-parser=aac,aac_latm,ac3,flac,mpegaudio,opus,vorbis \
  --enable-filter=aformat,anull,aresample,atrim \
  --enable-encoder=pcm_f32le --enable-muxer=pcm_f32le
make -j "${PALM_FFMPEG_BUILD_JOBS:-3}" ffmpeg
printf '%s\n' "$build_dir/ffmpeg"
