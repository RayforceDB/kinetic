# The Kinetic node: Bun, git, the Claude Code CLI and a full development environment. The
# contributor's agents run in here without restrictions (passwordless sudo, Docker's default
# capabilities, any package they install); the container is the boundary (SECURITY.md).
# The state directory (~/.kinetic on the host) is mounted at /home/kinetic/.kinetic: the node
# database, the pairing key, each agent's login (~/.kinetic/claude, codex, gemini, opencode), the
# agent CLIs installed on demand (tools/), every tool cache and user-space toolchain agents add
# (cache/), and the Debian packages they added with kinetic-install (packages.txt), installed again
# in a new container. Codex, Gemini CLI and OpenCode are not in the image: the first time the
# contributor enables one, `bun add --global` installs it into ~/.kinetic/tools.
#
# Layers go from what changes least to what changes most: Debian packages, then each pinned
# toolchain (Node.js, Go, Rust, Zig, uv, mise; bump one ARG and its checksums to update it), then
# Claude Code, then Rayforce's library, then Kinetic's own sources. amd64 and arm64.
# The release builds it from the previous release's layer cache: a layer whose step and inputs are
# unchanged is the same layer, so a node updating pulls only what changed (often just the last ones).
# What makes the cached layers change when they should, as the release passes them: PACKAGES_BASE (the
# year) rebuilds the Debian packages and every toolchain, PACKAGES_REFRESH (the month) only a small late
# layer with their security updates, CLAUDE_VERSION (the exact latest version) only Claude Code's.
# Build context: a checkout's root, or the kinetic-node.tar.gz release asset unpacked.
FROM mirror.gcr.io/oven/bun:1.4.4
SHELL ["/bin/sh", "-eu", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

# No manuals, docs or translations: they are most of a toolchain's size and no agent reads them.
RUN printf '%s\n' 'path-exclude /usr/share/doc/*' 'path-include /usr/share/doc/*/copyright' 'path-exclude /usr/share/man/*' \
      'path-exclude /usr/share/info/*' 'path-exclude /usr/share/locale/*' 'path-include /usr/share/locale/locale.alias' \
      > /etc/dpkg/dpkg.cfg.d/01-kinetic-nodoc \
 && mkdir -p /usr/share/man/man1
# git to clone and diff, curl for installers, tzdata so active hours follow the host's TZ, procps
# and ripgrep for the agents, sudo so they install what is missing; then C and C++ (GCC, Clang,
# LLVM, lld), debuggers, build systems, Python, Java, SQLite and the -dev libraries most native
# builds and Python wheels want.
# A new value rebuilds the Debian packages and everything above them (the release passes the year);
# the updates in between come in the small late layer PACKAGES_REFRESH keys.
ARG PACKAGES_BASE=none
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git git-lfs ca-certificates curl wget gnupg openssh-client tzdata procps ripgrep sudo less file patch jq \
      unzip zip xz-utils bzip2 zstd \
      build-essential gcc g++ make clang lld llvm gdb valgrind strace \
      cmake ninja-build meson autoconf automake libtool pkg-config \
      python3 python3-dev python3-venv python3-pip pipx \
      openjdk-25-jdk-headless sqlite3 \
      libssl-dev zlib1g-dev libffi-dev libsqlite3-dev libreadline-dev libbz2-dev liblzma-dev \
      libcurl4-openssl-dev libxml2-dev libyaml-dev libgmp-dev \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin \
 && git lfs install --system --skip-repo

# Node.js (LTS, with npm and npx). The base image's `node` is Bun's compatibility shim; the real
# one comes first on PATH.
ARG NODE_VERSION=26.15.0
ARG NODE_SHA256_AMD64=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6
ARG NODE_SHA256_ARM64=9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af
RUN case "$(dpkg --print-architecture)" in \
      amd64) a=x64 sum=$NODE_SHA256_AMD64 ;; arm64) a=arm64 sum=$NODE_SHA256_ARM64 ;; *) echo unsupported; exit 1 ;; esac \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /tmp/node.tar.xz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$a.tar.xz" \
 && echo "$sum  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 --no-same-owner \
 && rm -rf /tmp/node.tar.xz /opt/node/include /opt/node/share/doc /opt/node/share/man \
 && for b in node npm npx corepack; do ln -s "/opt/node/bin/$b" "/usr/local/bin/$b"; done \
 && node --version && npm --version

# Go, the official release.
ARG GO_VERSION=1.27.5
ARG GO_SHA256_AMD64=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
ARG GO_SHA256_ARM64=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
RUN case "$(dpkg --print-architecture)" in amd64) sum=$GO_SHA256_AMD64 ;; arm64) sum=$GO_SHA256_ARM64 ;; *) exit 1 ;; esac \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /tmp/go.tar.gz "https://go.dev/dl/go$GO_VERSION.linux-$(dpkg --print-architecture).tar.gz" \
 && echo "$sum  /tmp/go.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/go.tar.gz -C /usr/local --no-same-owner && rm /tmp/go.tar.gz && rm -rf /usr/local/go/test /usr/local/go/doc \
 && /usr/local/go/bin/go version

# Rust, stable through rustup (minimal profile, rustfmt and clippy), for every user. Agents' crates
# and cargo install go to ~/.kinetic/cache/cargo (CARGO_HOME there); the toolchain stays here.
ARG RUSTUP_VERSION=1.29.3
ARG RUSTUP_SHA256_AMD64=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55
ARG RUSTUP_SHA256_ARM64=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282
ARG RUST_TOOLCHAIN=stable
ENV RUSTUP_HOME=/usr/local/rustup
RUN case "$(dpkg --print-architecture)" in amd64) t=x86_64 sum=$RUSTUP_SHA256_AMD64 ;; arm64) t=aarch64 sum=$RUSTUP_SHA256_ARM64 ;; *) exit 1 ;; esac \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/$t-unknown-linux-gnu/rustup-init" \
 && echo "$sum  /tmp/rustup-init" | sha256sum -c - && chmod 755 /tmp/rustup-init \
 && CARGO_HOME=/usr/local/cargo /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "$RUST_TOOLCHAIN" -c rustfmt -c clippy \
 && rm /tmp/rustup-init && rm -rf /usr/local/rustup/downloads /usr/local/rustup/tmp \
 && chmod -R a+rwX /usr/local/rustup \
 && /usr/local/cargo/bin/cargo --version

# Zig.
ARG ZIG_VERSION=0.17.1
ARG ZIG_SHA256_AMD64=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a
ARG ZIG_SHA256_ARM64=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795
RUN case "$(dpkg --print-architecture)" in amd64) t=x86_64 sum=$ZIG_SHA256_AMD64 ;; arm64) t=aarch64 sum=$ZIG_SHA256_ARM64 ;; *) exit 1 ;; esac \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /tmp/zig.tar.xz "https://ziglang.org/download/$ZIG_VERSION/zig-$t-linux-$ZIG_VERSION.tar.xz" \
 && echo "$sum  /tmp/zig.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/zig && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 --no-same-owner && rm /tmp/zig.tar.xz \
 && rm -rf /opt/zig/doc && ln -s /opt/zig/zig /usr/local/bin/zig && zig version

# uv (Python environments and versions) and mise (any other runtime or version, in user space:
# its installs go to ~/.kinetic/cache/mise and stay).
ARG UV_VERSION=0.13.15
ARG UV_SHA256_AMD64=0bfe1e1319fcf977189b2cae1e39de6525f9412714a580b5c6d209d03e7dceab
ARG UV_SHA256_ARM64=9c7ffc5ef480251577f6388ef1c09b5d717a61df5b23bdbd03ebf63ee9102767
ARG MISE_VERSION=2026.12.9
ARG MISE_SHA256_AMD64=36e459756b4bbd30597f8218d87accd675a1ce41fc3494d9e7bb751966cf0d03
ARG MISE_SHA256_ARM64=fac352988badfe4f15f86e7e1e8667918200a459e1b4720b106fecbebc0eff51
RUN case "$(dpkg --print-architecture)" in \
      amd64) t=x86_64 m=x64 uvsum=$UV_SHA256_AMD64 misesum=$MISE_SHA256_AMD64 ;; arm64) t=aarch64 m=arm64 uvsum=$UV_SHA256_ARM64 misesum=$MISE_SHA256_ARM64 ;; *) exit 1 ;; esac \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /tmp/uv.tar.gz "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$t-unknown-linux-gnu.tar.gz" \
 && echo "$uvsum  /tmp/uv.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 --no-same-owner && rm /tmp/uv.tar.gz \
 && curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /usr/local/bin/mise "https://github.com/jdx/mise/releases/download/v$MISE_VERSION/mise-v$MISE_VERSION-linux-$m" \
 && echo "$misesum  /usr/local/bin/mise" | sha256sum -c - && chmod 755 /usr/local/bin/mise && strip /usr/local/bin/mise \
 && uv --version && mise --version

# Run as the contributor's uid, so files in the mounted state directory stay theirs; with
# passwordless sudo, so agents install what is missing (kinetic-install keeps it for later tasks).
ARG UID=1000
ARG GID=1000
COPY src/node/kinetic-install.sh /usr/local/bin/kinetic-install
RUN chmod 755 /usr/local/bin/kinetic-install \
 && userdel bun && rm -rf /home/bun \
 && groupadd --non-unique --gid "$GID" kinetic \
 && useradd --non-unique --uid "$UID" --gid "$GID" --create-home --home-dir /home/kinetic kinetic \
 && printf '%s\n' 'kinetic ALL=(ALL:ALL) NOPASSWD: ALL' 'Defaults:kinetic env_keep += "DEBIAN_FRONTEND"' > /etc/sudoers.d/kinetic \
 && chmod 440 /etc/sudoers.d/kinetic && visudo -cq \
 && printf '#!/bin/sh\nexec bun /opt/kinetic/src/node/kinetic.ts "$@"\n' > /usr/local/bin/kinetic \
 && chmod 755 /usr/local/bin/kinetic
USER kinetic
# The tool caches and user-space toolchains in ~/.kinetic (src/node/toolchain.ts sets the same for
# the agents it runs; here they also hold for a shell in the container).
ENV HOME=/home/kinetic \
    PATH=/home/kinetic/.local/bin:/home/kinetic/.kinetic/tools/bin:/home/kinetic/.kinetic/cache/mise/shims:/home/kinetic/.kinetic/cache/cargo/bin:/home/kinetic/.kinetic/cache/go/bin:/home/kinetic/.kinetic/cache/npm-global/bin:/usr/local/cargo/bin:/usr/local/go/bin:$PATH \
    DISABLE_AUTOUPDATER=1 \
    KINETIC_TOOLS=/home/kinetic/.kinetic/tools KINETIC_CACHE=/home/kinetic/.kinetic/cache \
    XDG_CACHE_HOME=/home/kinetic/.kinetic/cache/xdg PIP_CACHE_DIR=/home/kinetic/.kinetic/cache/pip \
    UV_CACHE_DIR=/home/kinetic/.kinetic/cache/uv UV_PYTHON_INSTALL_DIR=/home/kinetic/.kinetic/cache/uv/python \
    UV_TOOL_DIR=/home/kinetic/.kinetic/cache/uv/tools UV_TOOL_BIN_DIR=/home/kinetic/.kinetic/tools/bin \
    PIPX_HOME=/home/kinetic/.kinetic/cache/pipx PIPX_BIN_DIR=/home/kinetic/.kinetic/tools/bin \
    CARGO_HOME=/home/kinetic/.kinetic/cache/cargo GOPATH=/home/kinetic/.kinetic/cache/go \
    GOMODCACHE=/home/kinetic/.kinetic/cache/go/pkg/mod GOCACHE=/home/kinetic/.kinetic/cache/go-build \
    NODE_COMPILE_CACHE=/home/kinetic/.kinetic/cache/node-compile \
    npm_config_cache=/home/kinetic/.kinetic/cache/npm npm_config_prefix=/home/kinetic/.kinetic/cache/npm-global \
    BUN_INSTALL_CACHE_DIR=/home/kinetic/.kinetic/cache/bun ZIG_GLOBAL_CACHE_DIR=/home/kinetic/.kinetic/cache/zig \
    MISE_DATA_DIR=/home/kinetic/.kinetic/cache/mise MISE_CACHE_DIR=/home/kinetic/.kinetic/cache/mise-cache MISE_YES=1
# Claude Code, the official native installer (it verifies its download). CLAUDE_VERSION pins one; the
# release passes the latest version's number, so this layer changes only when Claude Code does. Latest, not
# stable: a new model comes with a new version, and stable lags a week or more behind.
ARG CLAUDE_VERSION=latest
RUN curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 https://claude.ai/install.sh | bash -s "$CLAUDE_VERSION" && claude --version
RUN git config --global user.name 'Kinetic agent' \
 && git config --global user.email 'agent@kinetic.invalid' \
 && git config --global init.defaultBranch main \
 && git config --global advice.detachedHead false
# Every agent keeps its login with the rest of the state, so it survives new containers and images.
# The node sets these for the agents it runs; here they also hold for a shell in the container.
# This container is the node's alone: what lies in its /tmp is what its agents left (src/node/clean.ts).
ENV KINETIC_ISOLATED=1
ENV CLAUDE_CONFIG_DIR=/home/kinetic/.kinetic/claude CODEX_HOME=/home/kinetic/.kinetic/codex \
    GEMINI_CLI_HOME=/home/kinetic/.kinetic/gemini
# The node's database engine (src/shared/rdb.ts): Rayforce's library, portable across this platform's
# CPUs: the release's, built natively, or built here from the source rayforce.json pins (scripts/rayforce-image.sh).
# Each release builds it anew, and its bytes may differ though its source does not: it comes after
# everything large, so a new one changes only this layer and the sources'.
USER root
# The Debian packages' updates since the large layer above was built: the release passes the month, so
# a node pulls them once a month as one small layer, not every toolchain again.
ARG PACKAGES_REFRESH=none
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin
COPY rayforce.json /opt/kinetic-rayforce/rayforce.json
COPY scripts/rayforce.sh scripts/rayforce-image.sh /opt/kinetic-rayforce/scripts/
COPY packaging/rayforce-libs/ /opt/kinetic-rayforce/prebuilt/
RUN sh /opt/kinetic-rayforce/scripts/rayforce-image.sh /usr/local/lib/kinetic /opt/kinetic-rayforce/prebuilt \
 && rm -rf /opt/kinetic-rayforce
# What building left in /tmp, some of it root's: a new node starts clean (src/node/clean.ts counts all that lies there).
RUN find /tmp -mindepth 1 -delete
USER kinetic
WORKDIR /opt/kinetic
COPY package.json tsconfig.json ./
COPY src/shared ./src/shared
COPY src/node ./src/node
WORKDIR /home/kinetic
ENTRYPOINT ["kinetic"]
CMD ["run"]
