# Kinetic hub image. Build from the repository root:
#   docker build -f packaging/hub/Dockerfile -t kinetic-hub .
# Configuration lives in /etc/kinetic-hub/hub.env (mount it, see HUB.md);
# the database in the /var/lib/kinetic-hub volume (hub.rdb, beside a hub.db from before 1.10).

# The database engine: Rayforce's shared library, built from the source rayforce.json pins
# (scripts/rayforce.sh), for the platform being built, portable across that platform's CPUs.
FROM mirror.gcr.io/library/debian:bookworm-slim AS rayforce
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git make gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/*
COPY rayforce.json /build/rayforce.json
COPY scripts/rayforce.sh /build/scripts/rayforce.sh
RUN sh /build/scripts/rayforce.sh /out "$(case "$(uname -m)" in aarch64|arm64) echo armv8-a ;; *) echo x86-64-v2 ;; esac)"

FROM mirror.gcr.io/oven/bun:1.4.4 AS build
WORKDIR /src
COPY package.json tsconfig.json ./
COPY src ./src
COPY board ./board
COPY roles ./roles
COPY rules ./rules
RUN bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
      --outfile=/out/kinetic-hub src/hub/kinetic-hub.ts \
 && /out/kinetic-hub --version \
 && mkdir -p /out/state/backups /out/config \
 && chmod 700 /out/state /out/state/backups /out/config

# glibc and libstdc++, no shell, uid 65532.
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /out/kinetic-hub /usr/local/bin/kinetic-hub
COPY --from=rayforce /out/librayforce.so /usr/local/lib/kinetic/librayforce.so
COPY --from=build --chown=65532:65532 /out/state /var/lib/kinetic-hub
COPY --from=build --chown=65532:65532 /out/config /etc/kinetic-hub
USER 65532:65532
ENV KINETIC_HUB_CONFIG=/etc/kinetic-hub/hub.env \
    KINETIC_HUB_DB=/var/lib/kinetic-hub/hub.db \
    KINETIC_HUB_LISTEN=0.0.0.0:8080
VOLUME /var/lib/kinetic-hub
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["/usr/local/bin/kinetic-hub", "health"]
ENTRYPOINT ["/usr/local/bin/kinetic-hub"]
CMD ["serve"]
