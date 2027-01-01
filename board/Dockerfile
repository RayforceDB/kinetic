# The Kinetic board's image: its built files behind a small static server. Build from the repository root:
#   docker build -f board/Dockerfile -t kinetic-board .
# It holds no state and no settings and talks to nobody: the hub fetches the pages from it on port 8080 (HUB.md, The board).
FROM mirror.gcr.io/oven/bun:1.4.4 AS build
WORKDIR /src/board
COPY board/package.json board/bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY board ./
# What the board shares with the site and the hub.
COPY web/src/site/logo.tsx web/src/site/brand.ts web/src/site/brands.ts web/src/site/base.ts /src/web/src/site/
COPY src/shared/role-adds.ts /src/src/shared/
RUN bun run build && bun compress.ts dist

FROM mirror.gcr.io/library/caddy:2-alpine
COPY board/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/board/dist /srv
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/build.json"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
