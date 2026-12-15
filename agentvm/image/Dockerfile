# Claude Code is not in it: its licence keeps it out of a ready-made image, so a run gets it in /agent/harness.
# No sign-in and no token in it: the harness gets its config folder from the run, never from here.
FROM node:26-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
ARG CODEX_VERSION=0.171.0
ARG OPENCODE_VERSION=2.4.1
ARG OPENCODE_SHA256_ARM64=cb28cf94541aeb62a4b2ea5997a99b5dd6bae595a772f36fbe279299f2032a4f
ARG OPENCODE_SHA256_AMD64=9ddd18e3faf64eaeccf6a0fcbc96a5c7a14520ae5fd5b61e5be51d894f478b47
ARG OPENCODE_LICENSE_SHA256=625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b
LABEL org.yourcanvas.image=yce-agentvm
# ripgrep for OpenCode's grep and glob tools: without one on the PATH it downloads its own from github.com, which the
# filter refuses.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates socat curl ripgrep \
 && npm install -g @openai/codex@${CODEX_VERSION} && npm cache clean --force \
 && userdel -r node \
 && groupadd -g 1000 agent && useradd -m -u 501 -g agent -s /bin/bash agent
RUN arch=$(dpkg --print-architecture) \
 && case $arch in arm64) name=arm64 sum=${OPENCODE_SHA256_ARM64} ;; amd64) name=x64 sum=${OPENCODE_SHA256_AMD64} ;; *) exit 1 ;; esac \
 && release=https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION} \
 && curl -fsSL $release/opencode-linux-$name.tar.gz -o /tmp/opencode.tar.gz \
 && echo "$sum  /tmp/opencode.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/opencode.tar.gz -C /usr/local/bin opencode && chown root:root /usr/local/bin/opencode \
 && mkdir -p /usr/local/share/doc/opencode \
 && curl -fsSL https://raw.githubusercontent.com/anomalyco/opencode/v${OPENCODE_VERSION}/LICENSE -o /usr/local/share/doc/opencode/LICENSE \
 && echo "${OPENCODE_LICENSE_SHA256}  /usr/local/share/doc/opencode/LICENSE" | sha256sum -c - \
 && rm -f /tmp/opencode.tar.gz
USER agent
RUN test "$(HOME=/tmp/v codex --version | cut -d' ' -f2)" = "${CODEX_VERSION}" \
 && test "$(HOME=/tmp/v opencode --version)" = "opencode v${OPENCODE_VERSION}" && rm -rf /tmp/v /tmp/.bun-*
USER root
RUN apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*
COPY init.sh /agent/init.sh
RUN chmod 755 /agent/init.sh && mkdir -p /agent/run /agent/harness /agent/layer /project /scratch
