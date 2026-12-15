# The Kinetic node: Bun, git and the Claude Code CLI. The contributor's agents run in here with
# every tool turned on; the container is the boundary. The state directory (~/.kinetic on the
# host) is mounted at /home/kinetic/.kinetic: the node database, the pairing key and each agent's
# login (~/.kinetic/claude, codex, gemini, opencode). Codex, Gemini CLI and OpenCode are not in the
# image: the first time the contributor enables one, `bun add --global` installs it into
# ~/.kinetic/tools, where it stays across containers and images. Together they are close to 1 GB,
# most contributors use one or two, and Bun installs them without Node.js; they run on Bun's
# Node.js compatibility (the base image puts it on PATH as `node`).
# Build context: a checkout's root, or the kinetic-node.tar.gz release asset unpacked.
FROM oven/bun:1.4.4
# git to clone and diff, curl for the Claude Code installer, tzdata so active hours follow the
# host's TZ, procps for the agent's own process tools, ripgrep for the agents' code search.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl tzdata procps ripgrep \
 && rm -rf /var/lib/apt/lists/*
# Run as the contributor's uid, so files in the mounted state directory stay theirs.
ARG UID=1000
ARG GID=1000
RUN userdel bun && rm -rf /home/bun \
 && groupadd --non-unique --gid "$GID" kinetic \
 && useradd --non-unique --uid "$UID" --gid "$GID" --create-home --home-dir /home/kinetic kinetic \
 && printf '#!/bin/sh\nexec bun /opt/kinetic/src/node/kinetic.ts "$@"\n' > /usr/local/bin/kinetic \
 && chmod 755 /usr/local/bin/kinetic
USER kinetic
ENV HOME=/home/kinetic PATH=/home/kinetic/.local/bin:/home/kinetic/.kinetic/tools/bin:$PATH DISABLE_AUTOUPDATER=1
# Claude Code, the official native installer (it verifies its download). CLAUDE_VERSION pins one.
ARG CLAUDE_VERSION=stable
RUN curl -fsSL https://claude.ai/install.sh | bash -s "$CLAUDE_VERSION" && claude --version
RUN git config --global user.name 'Kinetic agent' \
 && git config --global user.email 'agent@kinetic.invalid' \
 && git config --global init.defaultBranch main \
 && git config --global advice.detachedHead false
# Every agent keeps its login with the rest of the state, so it survives new containers and images.
# The node sets these for the agents it runs; here they also hold for a shell in the container.
ENV CLAUDE_CONFIG_DIR=/home/kinetic/.kinetic/claude CODEX_HOME=/home/kinetic/.kinetic/codex \
    GEMINI_CLI_HOME=/home/kinetic/.kinetic/gemini
WORKDIR /opt/kinetic
COPY package.json tsconfig.json ./
COPY src/shared ./src/shared
COPY src/node ./src/node
WORKDIR /home/kinetic
ENTRYPOINT ["kinetic"]
CMD ["run"]
