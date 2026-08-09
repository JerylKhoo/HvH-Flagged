# FLAGGED — one image, three roles (game server / API / client).
#
# NOTE: deliberately no `# syntax=docker/dockerfile:1` directive. That line
# makes BuildKit fetch an external frontend image from Docker Hub on every
# build, so a flaky network or a Hub outage fails the build before it starts
# ("TLS handshake timeout" resolving docker/dockerfile:1). Nothing here needs
# a newer frontend than the built-in one, so dropping it makes builds work
# offline and on a bad connection.
#
# A single build stage is shared by all three services because they live in one
# npm workspace and share `@flagged/sim` + `@flagged/sdk`; building them
# separately would compile the shared packages three times. `docker-compose.yml`
# picks the role per container via `command:`.
#
# Native dependencies (`better-sqlite3`, `onnxruntime-node`) need a toolchain to
# compile against this image's Node ABI, hence `build-essential` + `python3` in
# the builder. They are NOT in the runtime image.

# ---------------------------------------------------------------------------
# Stage 1: build — install deps, compile TS, bundle the client
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS builder

# node-gyp needs these to build better-sqlite3 / onnxruntime-node from source.
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy manifests first so `npm ci` is cached and only re-runs when deps change.
COPY package.json package-lock.json ./
COPY packages/sim/package.json      packages/sim/
COPY packages/sdk/package.json      packages/sdk/
COPY packages/server/package.json   packages/server/
COPY packages/client/package.json   packages/client/
COPY packages/api/package.json      packages/api/

# `npm ci` alone is not enough here. The committed lockfile was generated on
# the host (macOS/arm64), so it pins that platform's optional binaries — and
# npm has a long-standing bug where platform-specific optional deps are skipped
# rather than re-resolved for the build platform (npm/cli#4828). Inside a Linux
# container the build then dies with
# "Cannot find module @rollup/rollup-linux-*". Installing rollup's and
# esbuild's native packages for THIS platform afterwards fixes it without
# discarding the lockfile's pinned versions for everything else.
RUN npm ci \
    && npm install --no-save \
       rollup@$(node -p "require('./node_modules/rollup/package.json').version") \
       esbuild@$(node -p "require('./node_modules/esbuild/package.json').version")

# Source + build config.
COPY tsconfig.base.json tsconfig.json vitest.config.ts ./
COPY packages/ packages/

# VITE_* build args are declared but INTENTIONALLY have no defaults.
#
# Vite inlines these at build time, so a default of `http://localhost:3001`
# becomes a string literal in the shipped bundle — and `localhost` in a
# visitor's browser means THEIR machine, not this host. The page loads and
# every API call fails, which is what "cannot connect to API" on signup was.
#
# Left empty, `packages/client/src/config.ts` falls back to
# `window.location.hostname`, so the client always talks to whatever machine
# served it and `docker compose up` just works over a LAN.
#
# Pass these explicitly only to point the client at a backend on a DIFFERENT
# host from the frontend.
ARG VITE_GAME_SERVER_URL=
ARG VITE_API_URL=
ENV VITE_GAME_SERVER_URL=$VITE_GAME_SERVER_URL \
    VITE_API_URL=$VITE_API_URL

# Build the SDK FIRST. `Editor.tsx` imports `sdk/dist/flagged.d.ts?raw` (the
# type surface fed to Monaco for autocomplete), and `dist/` is .dockerignore'd
# — so it must be generated inside the image before the client bundles. Without
# this, `npm run build --workspaces` runs alphabetically (client before sdk) and
# vite fails with "Could not resolve ../../sdk/dist/flagged.d.ts?raw". It only
# works on a dev machine because dist/ already exists there.
RUN npm run build --workspace @flagged/sdk

# Then everything else (tsc -b for the services, vite build for the client).
RUN npm run build --workspaces --if-present

# Drop dev dependencies so the runtime image only carries what it executes.
RUN npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 2: runtime
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

# `tini` reaps zombies and forwards signals, so Ctrl-C / `docker compose down`
# stops the Node processes promptly instead of waiting for a 10s SIGKILL.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

# Compiled output + pruned production dependencies.
COPY --from=builder /app/node_modules      ./node_modules
COPY --from=builder /app/package.json      ./package.json
COPY --from=builder /app/packages          ./packages

# The trained detector model. `.gitignore` excludes
# `packages/detector-train/out/`, so a clean clone has no model — the server
# already degrades gracefully ("detector DISABLED") rather than crashing, and
# the COPY below is optional so the build does not fail without it.
# See RUNNING.md for how to regenerate it.
COPY --from=builder /app/packages/detector-train/ ./packages/detector-train/

# Run unprivileged. The `node` user ships with the base image (uid 1000).
# /app/data is where the SQLite volume mounts; it must be writable by that user.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

ENTRYPOINT ["/usr/bin/tini", "--"]

# Overridden per service in docker-compose.yml.
CMD ["node", "packages/server/dist/index.js"]

# ---------------------------------------------------------------------------
# Stage 3: client — the built SPA served by nginx
# ---------------------------------------------------------------------------
# Separate from the Node runtime because the client is pure static output after
# `vite build`: no Node process, no dependencies, ~30MB instead of ~400MB.
FROM nginx:1.27-alpine AS client

COPY --from=builder /app/packages/client/dist /usr/share/nginx/html
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080

# nginx's own image already handles signals correctly.
CMD ["nginx", "-g", "daemon off;"]
