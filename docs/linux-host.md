# Preparing a Linux host for the agent VM

What a Linux host needs before `agentvm/build.sh` builds the starter and the guest image there. Measured on a
Raspberry Pi 4 (4 GB, Ubuntu 22.04, kernel 5.15, aarch64, ext4) on 22 November 2026; Intel is not measured yet.
Everything below except step 1 runs as the engine's own user, without administrator rights.

## 1. As administrator, once

- Packages: `build-essential libclang-dev patchelf git curl` and Docker Engine (`docker` group for the user).
  Node 26 is not in Ubuntu: take the tarball from nodejs.org.
- The user in the group `kvm`: `sudo usermod -aG kvm <user>`, then a fresh login. Check:
  `test -r /dev/kvm -a -w /dev/kvm && echo usable`.

## 2. libkrun, into the cache folder

The starter links against libkrun 1.19.8, which loads libkrunfw 5.6.4 (the guest's kernel). Both go into
`$YCE_AGENTVM/libkrun` (default `~/.cache/yce-agentvm/libkrun`; another place through `YCE_LIBKRUN`):

```sh
P=${YCE_LIBKRUN:-${YCE_AGENTVM:-$HOME/.cache/yce-agentvm}/libkrun}
mkdir -p $P/lib64
# libkrunfw: the release's prebuilt library (libkrunfw-aarch64.tgz, or -x86_64.tgz)
curl -fsSL https://github.com/containers/libkrunfw/releases/download/v5.6.4/libkrunfw-$(uname -m).tgz | tar -xz
cp -P lib/*-linux-gnu/libkrunfw.so* $P/lib64/
# libkrun: from source at the tag, with block devices (the guest's root is a disk) and networking (the supervisor's
# engine machine shares this libkrun); needs Rust (rustup, stable)
git clone --depth 1 --branch v1.19.8 https://github.com/containers/libkrun && cd libkrun
make BLK=1 NET=1 && make install PREFIX=$P BLK=1 NET=1
```

On the Pi the build takes about half a minute once Rust's crates are fetched, and about 430 MB of memory.

## 3. The starter and the image

`sh agentvm/build.sh` (needs Docker and the network for the image). The guest's user `agent` has the fixed ids
501:1000, so one image serves every host user; libkrun's shared folders on Linux take a write only from root and the
host's own user, so each run gives `agent` the host user's ids.

## What to expect

On the Pi: the image builds in about 7.5 minutes (1.1 GB on disk). A run boots the one image read-only, with no copy of it:
an agent VM running `true` takes about 1.2 seconds from start to end (29 November 2026; before, a run's start copied
the 2 GiB image whole on ext4, about 16 seconds).
Giving the agent the host user's ids adds about 0.1 seconds to a run.
One agent run took at most 384 MiB of memory (Claude Code or Codex against the stand-in vendor), with 2.1 GB of
the Pi's memory still free beside the connection engine (then a container; since then it runs in its own engine
machine, which takes 2 GiB on a Pi with 4 GB).
