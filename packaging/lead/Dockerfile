# Kinetic's lead run by Claude Code (HUB.md, A lead run by Claude Code). Build from the repository root:
#   docker build -f packaging/lead/Dockerfile -t kinetic-lead .
# It reaches the hub and Claude, nothing else: no repository, no Docker socket, no login but Claude's. Its place in the
# hub's log, its hub token and Claude Code's sign-in are in the /state volume.
FROM mirror.gcr.io/oven/bun:1.4.4
WORKDIR /app/lead
COPY lead/package.json lead/bun.lock ./
RUN bun install --frozen-lockfile --production && rm -rf /root/.bun/install/cache
COPY lead/src ./src
# What it shares with the hub.
COPY src/shared /app/src/shared
RUN install -d -o bun -g bun -m 700 /state
ENV HOME=/state CLAUDE_CONFIG_DIR=/state/claude KINETIC_LEAD_STATE=/state DISABLE_AUTOUPDATER=1
USER bun
VOLUME /state
ENTRYPOINT ["bun","/app/lead/src/kinetic-lead.ts"]
