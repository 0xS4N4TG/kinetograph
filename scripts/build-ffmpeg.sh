#!/usr/bin/env bash
# Builds the static, LGPL-only ffmpeg that the published @kinetographdev/native addon links.
#
#   scripts/build-ffmpeg.sh PREFIX
#
# Installs headers, static libraries and pkg-config files into PREFIX. Then build the addon with
#
#   PKG_CONFIG_PATH=PREFIX/lib/pkgconfig npm run build:release -w @kinetographdev/native -- --features ffmpeg-static      (macOS, Linux)
#   FFMPEG_DIR=PREFIX                    npm run build:release -w @kinetographdev/native -- --features ffmpeg-static      (Windows)
#
# Licence: no --enable-gpl, --enable-version3 or --enable-nonfree anywhere, so libavcodec and the rest are LGPL 2.1+
# and the Apache-2.0-licensed addon may link them statically. That rules out libx264 and libx265 (GPL). H.264 comes from
#   macOS    VideoToolbox (the system's) and libopenh264 (BSD, built here from source)
#   Linux    libopenh264, and NVENC (the NVIDIA driver's library, loaded at run time, nothing linked)
#   Windows  Media Foundation (h264_mf, system DLLs) and NVENC
# VP8 and VP9 come from libvpx (BSD-3-Clause, built here from source) on macOS and Linux. Windows has no libvpx yet:
# libvpx builds there only through its Visual Studio project generator, not through this MSYS2 script.
# x264 is offered another way, as a separate GPL ffmpeg program (scripts/build-ffmpeg-gpl.sh); nothing GPL is linked.
# The script ends by checking ffmpeg's own licence line.
set -euo pipefail

FFMPEG_REF=n9.1                # ffmpeg-sys-next 9.1.x targets ffmpeg 9.1
OPENH264_REF=v2.6.0           # BSD-2-Clause
LIBVPX_REF=v1.15.0            # BSD-3-Clause
NVCODEC_REF=n13.0.19.1        # ffnvcodec headers, MIT; ffmpeg 9.1 wants API 13.0

PREFIX=${1:?usage: build-ffmpeg.sh PREFIX}
mkdir -p "$PREFIX"
PREFIX=$(cd "$PREFIX" && pwd)
WORK=${FFMPEG_WORK:-$PREFIX/../ffmpeg-work}
mkdir -p "$WORK"
WORK=$(cd "$WORK" && pwd)

case "$(uname -s)" in
  Darwin) OS=macos ;;
  Linux) OS=linux ;;
  MINGW* | MSYS* | CYGWIN*) OS=windows ;;
  *) echo "unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
JOBS=$( (nproc || sysctl -n hw.ncpu || echo 4) 2>/dev/null | head -1)
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"

clone() { # url ref dir
  rm -rf "$3"
  git -c advice.detachedHead=false -c core.autocrlf=false clone --quiet --depth=1 -b "$2" "$1" "$3"
}

CONFIG=(
  --prefix="$PREFIX"
  --enable-static --disable-shared --enable-pic
  --disable-autodetect --disable-programs --disable-doc --disable-debug
  --enable-stripping
)

# NVENC: the header-only ffnvcodec; the encoder opens the driver's library when it is used (no link dependency).
if [ "$OS" = linux ] || [ "$OS" = windows ]; then
  clone https://github.com/FFmpeg/nv-codec-headers "$NVCODEC_REF" "$WORK/nv-codec-headers"
  make -C "$WORK/nv-codec-headers" PREFIX="$PREFIX" install >/dev/null
  CONFIG+=(--enable-ffnvcodec --enable-nvenc)
fi

# libopenh264: a static library from source (Ubuntu and Debian ship only the shared one, which would then be a run-time
# dependency). x86 needs nasm.
if [ "$OS" = macos ] || [ "$OS" = linux ]; then
  if [ ! -f "$PREFIX/lib/libopenh264.a" ]; then
    clone https://github.com/cisco/openh264 "$OPENH264_REF" "$WORK/openh264"
    # CFLAGS/CXXFLAGS from the environment: openh264's makefiles append to them. -fPIC because the static library ends
    # up inside a shared object.
    CFLAGS="-fPIC -O2" CXXFLAGS="-fPIC -O2" \
      make -C "$WORK/openh264" -j"$JOBS" PREFIX="$PREFIX" BUILDTYPE=Release install-static >/dev/null
  fi
  # openh264.pc names the GNU C++ runtime; macOS has libc++.
  if [ "$OS" = macos ]; then sed -i '' 's/-lstdc++/-lc++/g' "$PREFIX/lib/pkgconfig/openh264.pc"; fi
  CONFIG+=(--enable-libopenh264 --pkg-config-flags=--static)

  # libvpx: static, from source. x86 needs nasm (or yasm), which libvpx's configure finds itself.
  if [ ! -f "$PREFIX/lib/libvpx.a" ]; then
    clone https://github.com/webmproject/libvpx "$LIBVPX_REF" "$WORK/libvpx"
    (cd "$WORK/libvpx" && ./configure --prefix="$PREFIX" --enable-pic --enable-static --disable-shared \
        --enable-vp9-highbitdepth --disable-examples --disable-tools --disable-docs --disable-unit-tests \
        >"$WORK/libvpx-configure.log" 2>&1 || { tail -30 "$WORK/libvpx-configure.log"; exit 1; }
      make -j"$JOBS" >"$WORK/libvpx-make.log" 2>&1 || { tail -30 "$WORK/libvpx-make.log"; exit 1; }
      make install >/dev/null)
  fi
  CONFIG+=(--enable-libvpx)
fi

case "$OS" in
  macos) CONFIG+=(--enable-videotoolbox --enable-zlib) ;;
  linux) CONFIG+=(--enable-zlib) ;;
  windows)
    # MSVC's cl and link (run this from a shell where vcvars has been loaded) and Media Foundation for h264_mf.
    # mfenc.c embeds an AVD3D11VADeviceContext in its context struct, which exists only with CONFIG_D3D11VA (the
    # autodetect that would set it is off); without it MSVC reports MFContext undeclared. System headers, no GPL.
    # -MD: cl defaults to the static CRT (/MT), Rust links the dynamic one (/MD); mixing them fails with LNK2038.
    # dshow and vfwcap are camera inputs that need DirectShow and VfW libraries nothing here uses.
    # gfxcapture is a C++ WinRT screen-capture filter that --enable-d3d11va would switch on; it needs the C++ runtime.
    CONFIG+=(--toolchain=msvc --enable-mediafoundation --enable-d3d11va --disable-filter=gfxcapture
      --disable-indev=dshow --disable-indev=vfwcap
      --extra-cflags=-MD --extra-cxxflags=-MD)
    ;;
esac

clone https://github.com/FFmpeg/FFmpeg "$FFMPEG_REF" "$WORK/ffmpeg"
cd "$WORK/ffmpeg"
./configure "${CONFIG[@]}" --extra-cflags=-w >"$WORK/configure.log" 2>&1 || { tail -50 "$WORK/configure.log"; exit 1; }
make -j"$JOBS" >"$WORK/make.log" 2>&1 || { grep -m20 -n -i 'error' "$WORK/make.log"; tail -30 "$WORK/make.log"; exit 1; }
make install >/dev/null

# MSVC's linker looks for avcodec.lib. With --toolchain=msvc ffmpeg installs exactly that; a MinGW-style libavcodec.a
# gets a .lib copy.
if [ "$OS" = windows ]; then
  for f in "$PREFIX"/lib/lib*.a; do
    [ -e "$f" ] || continue
    b=$(basename "$f" .a)
    cp "$f" "$PREFIX/lib/${b#lib}.lib"
  done
  ls "$PREFIX"/lib
fi

# The licence check: LGPL, and none of the GPL or non-free pieces.
echo "--- $(grep '#define FFMPEG_LICENSE' config.h)"
grep -q '#define FFMPEG_LICENSE "LGPL version 2.1 or later"' config.h
grep -q '#define CONFIG_GPL 0' config.h
grep -q '#define CONFIG_NONFREE 0' config.h
grep -q '#define CONFIG_VERSION3 0' config.h
! grep -q '#define CONFIG_LIBX26[45] 1' config.h
echo "ffmpeg $FFMPEG_REF (LGPL-only, static) installed in $PREFIX"
