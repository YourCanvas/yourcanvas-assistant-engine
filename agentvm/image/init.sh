#!/bin/bash
set -u
mounted() { grep -qs " $1 " /proc/mounts; }
fail() {
  echo "agent-vm: $*" >&2
  mounted /agent/run && perl -e 'sysopen(my $f, $ARGV[0], 0) and ioctl($f, 0x7602, 125)' /agent/run
  exit 125
}
mounted /proc || mount -t proc proc /proc || fail "mount /proc"
if [ "$(stat -f -c %T /)" != overlayfs ]; then
  mount -t tmpfs -o size=25%,mode=700 layer /agent/layer || fail "make the run's layer"
  mkdir /agent/layer/upper /agent/layer/work /agent/layer/root
  mount -t overlay overlay -o lowerdir=/,upperdir=/agent/layer/upper,workdir=/agent/layer/work /agent/layer/root \
    || fail "lay the run's layer over the image"
  exec chroot /agent/layer/root /agent/init.sh
fi
mount -t virtiofs -o ro run /agent/run || fail "mount the run's folder"
[ -r /agent/run/init.sh ] || fail "the run's folder has no init.sh"
exec /bin/bash /agent/run/init.sh
