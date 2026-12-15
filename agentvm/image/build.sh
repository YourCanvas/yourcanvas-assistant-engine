#!/bin/sh
set -eu
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUT=${YCE_AGENTVM:-$HOME/.cache/yce-agentvm}
OS=$(uname -s)
SIZE=${YCE_AGENTVM_ROOT_SIZE:-2G}
TAG=yce-agentvm
EPOCH=1767225600
UUID=6f0e3c2a-9b41-4d57-8e1a-2c7d5b9f4a10
mkdir -p "$OUT"
docker build -q -t $TAG "$HERE" > /dev/null
versions=$(docker run --rm --user agent --entrypoint sh $TAG -c \
  'echo "codex $(codex --version | cut -d" " -f2)"; echo "opencode $(HOME=/tmp/v opencode --version | sed s/^opencode.v//)"')
cid=$(docker create $TAG)
trap 'docker rm -f "$cid" > /dev/null 2>&1; rm -f "$OUT/rootfs.tar" "$OUT/agent-root.img.new"' EXIT
docker export "$cid" -o "$OUT/rootfs.tar"
# macOS has no mke2fs that keeps owners: write the disk as root in a throw-away container. On Linux the file it
# writes is root's: it is given to this user (on a Mac Docker does so already).
own=true
[ "$OS" = Darwin ] || own="chown $(id -u):$(id -g) /out/agent-root.img.new"
docker run --rm -e DEBIAN_FRONTEND=noninteractive -v "$OUT:/out" \
  debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 sh -c "
  set -e
  apt-get update -qq > /dev/null && apt-get install -y -qq --no-install-recommends e2fsprogs > /dev/null
  mkdir /r && tar -xpf /out/rootfs.tar -C /r && rm -f /r/.dockerenv
  find /r -xdev -newermt @$EPOCH -exec touch -h -d @$EPOCH {} +
  SOURCE_DATE_EPOCH=$EPOCH E2FSPROGS_FAKE_TIME=$EPOCH \
    mke2fs -q -t ext4 -L agentroot -O ^has_journal -U $UUID -E hash_seed=$UUID,root_owner=0:0 \
    -d /r /out/agent-root.img.new $SIZE
  $own"
mv -f "$OUT/agent-root.img.new" "$OUT/agent-root.img"
printf '%s\n' "$versions" > "$OUT/agent-root.versions"
rm -f "$OUT/rootfs.tar"
docker image prune -f --filter label=org.yourcanvas.image=$TAG > /dev/null
echo "image: $OUT/agent-root.img, $(du -k "$OUT/agent-root.img" | cut -f1) KB on disk"
