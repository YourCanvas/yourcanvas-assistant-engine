#!/bin/bash
set -u
# libkrun's init reports the exit code only with a virtio-fs root, not with this disk; any virtio-fs share takes the
# same request (ioctl 0x7602), so it is made here on the run's folder.
finish() {
  sync
  perl -e 'sysopen(my $f, $ARGV[0], 0) or exit 1; ioctl($f, 0x7602, 0 + $ARGV[1]) or exit 1' /agent/run "$1" \
    || echo "agent-vm: could not report the exit code $1" >&2
  exit "$1"
}
fail() { echo "agent-vm: $*" >&2; finish 125; }
mounted() { grep -qs " $1 " /proc/mounts; }
mounted /sys || mount -t sysfs sysfs /sys
mounted /dev || mount -t devtmpfs devtmpfs /dev
mkdir -p /dev/shm /dev/pts
# A tmpfs without a size would take half the VM's memory each, past the layer's quarter.
mounted /dev/shm || mount -t tmpfs -o size=64m,mode=1777,nosuid,nodev shm /dev/shm
mounted /dev/pts || mount -t devpts devpts /dev/pts
mkdir -p /tmp && chmod 1777 /tmp
mount -t virtiofs -o ro project /project || fail "mount the project folder"
mount -t virtiofs scratch /scratch || fail "mount the scratch folder"
if [ -e /agent/run/harness ]; then
  mount -t virtiofs -o ro,nosuid,nodev harness /agent/harness || fail "mount the harness's folder"
fi
# On Linux libkrun's shared folders take a write only from root and the starter's user (YCE_IDS, uid:gid): the agent
# gets those ids. A host user root keeps the image's ids (the harness never runs as root).
if [ -n "${YCE_IDS:-}" ]; then
  uid=${YCE_IDS%%:*} gid=${YCE_IDS#*:}
  case $uid:$gid in *[!0-9:]* | :* | *: | *:*:*) fail "the host's ids are not a uid and a gid: $YCE_IDS" ;; esac
  if [ "$uid" != 0 ]; then
    [ "$(id -g agent)" = "$gid" ] || groupmod -o -g "$gid" agent || fail "give the agent the host's group id"
    [ "$(id -u agent)" = "$uid" ] || usermod -o -u "$uid" agent || fail "give the agent the host's user id"
  fi
fi
hostname agentvm 2> /dev/null
[ -n "${YCE_NOW:-}" ] && date -s "@$YCE_NOW" > /dev/null 2>&1

bridge() { setpriv --reuid=nobody --regid=nogroup --clear-groups \
  socat TCP-LISTEN:$1,bind=127.0.0.1,fork,reuseaddr VSOCK-CONNECT:2:$2 2> /dev/null & }
PROXY_PORT=3128
FORWARDER_PORT=8317
bridge $PROXY_PORT 1080
bridge $FORWARDER_PORT 1081
listens() { grep -q "$(printf ':%04X ' "$1")" /proc/net/tcp; }
for _ in $(seq 1 100); do
  listens $PROXY_PORT && listens $FORWARDER_PORT && break
  sleep 0.02
done
listens $PROXY_PORT && listens $FORWARDER_PORT || fail "the two ways out did not open"

mapfile -d '' -t envs < /agent/run/env || fail "read the run's environment"
mapfile -d '' -t argv < /agent/run/argv || fail "read the run's command"
[ ${#argv[@]} -gt 0 ] || fail "the run has no command"
cd /project || fail "cd /project"
stdin=/dev/null
[ -e /agent/run/stdin ] && stdin=/agent/run/stdin
if [ -e /agent/run/input ]; then
  # Through a pipe: Claude Code reads no line from the console's device itself.
  mkfifo -m 600 /tmp/.input || fail "make the input's pipe"
  exec 3<&0
  cat <&3 > /tmp/.input 3<&- &
  setpriv --reuid=agent --regid=agent --init-groups env -i "${envs[@]}" "${argv[@]}" < /tmp/.input 3<&-
else
  setpriv --reuid=agent --regid=agent --init-groups env -i "${envs[@]}" "${argv[@]}" < "$stdin"
fi
finish $?
