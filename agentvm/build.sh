#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUT=${YCE_AGENTVM:-$HOME/.cache/yce-agentvm}
LIBKRUN=${YCE_LIBKRUN:-$OUT/libkrun}
OS=$(uname -s)
what=${1:-all}
mkdir -p "$OUT/bin"

build_starter() {
  if [ "$OS" = Darwin ]; then
    # Its rpath finds libkrun and, for libkrun's own dlopen, libkrunfw: a signed program ignores DYLD_* variables.
    if [ -n "${YCE_LIBKRUN:-}" ]; then
      inc=$LIBKRUN/include lib=$LIBKRUN/lib
      rpath=@executable_path/$(perl -MFile::Spec -MCwd=abs_path -e 'print File::Spec->abs2rel(abs_path($ARGV[0]), abs_path($ARGV[1]))' "$lib" "$OUT/bin")
    else
      brew=$(brew --prefix 2> /dev/null || echo /opt/homebrew)
      inc=$brew/opt/libkrun/include lib=$brew/opt/libkrun/lib rpath=$brew/lib
    fi
    clang -O2 -Wall -Werror -o "$OUT/bin/yce-starter.new" "$HERE/starter.c" -I"$inc" -L"$lib" -lkrun -Wl,-rpath,"$rpath"
    codesign -s - --force --entitlements "$HERE/starter.entitlements" "$OUT/bin/yce-starter.new" 2> /dev/null
  else
    # An rpath of the old kind (DT_RPATH): libkrun's own dlopen of libkrunfw searches it too.
    rpath='$ORIGIN/'$(realpath -m --relative-to="$OUT/bin" "$LIBKRUN/lib64")
    cc -O2 -Wall -Werror -o "$OUT/bin/yce-starter.new" "$HERE/starter.c" \
      -I"$LIBKRUN/include" -L"$LIBKRUN/lib64" -lkrun -Wl,--disable-new-dtags,-rpath,"$rpath"
  fi
  mv -f "$OUT/bin/yce-starter.new" "$OUT/bin/yce-starter"
  echo "starter: $OUT/bin/yce-starter"
}

build_image() {
  sh "$HERE/image/build.sh"
  note_claude_code
}

fetch_claude_code() {
  node "$HERE/../src/claude-code-release.ts" "$OUT"
  note_claude_code
}

note_claude_code() {
  v=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$HERE/claude-code.json")
  { if [ -x "$OUT/claude-code/$v/claude" ]; then echo "claude-code $v"; fi; grep -v '^claude-code ' "$OUT/agent-root.versions" 2> /dev/null; } \
    > "$OUT/agent-root.versions.new" || true
  mv -f "$OUT/agent-root.versions.new" "$OUT/agent-root.versions"
  cat "$OUT/agent-root.versions"
}

case $what in
starter) build_starter ;;
image) build_image ;;
claude-code) fetch_claude_code ;;
all) build_starter; build_image; fetch_claude_code ;;
*) echo "usage: agentvm/build.sh [starter|image|claude-code]" >&2; exit 2 ;;
esac
