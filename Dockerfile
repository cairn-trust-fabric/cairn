# CAIRN headless service engine — Linux container.
#
# ── THIS HAD NEVER BEEN BUILT ────────────────────────────────────────────────
# A Dockerfile existed from 2.0.0 and `docs/ROADMAP-V3.md` R5a recorded that it
# had never been executed. It was built for the first time on 2026-08-22 and
# failed on its first instruction that does work. What follows is what it took to
# make it run, kept as comments because each one is a thing the next person would
# otherwise rediscover.
#
#   1. `node:20-slim` cannot run this application at all. `src/memory/db.js` uses
#      the built-in `node:sqlite`, which arrived in Node 22.5. The base image was
#      three years older than the code's own stated requirement, and its header
#      says "Node 22 LTS+" in as many words.
#
#   2. `npm ci` failed before that mattered. `active-win` — a DESKTOP dependency
#      that reports the foreground window — publishes no prebuilt binary for
#      linux-x64 (404 from its own release page) and falls back to a source
#      compile that `-slim` has no toolchain for. So the build died on a native
#      module for a feature a headless container does not have.
#
#   3. `mkdir -p /app/vault` ran as root and `USER node` came after it, so the
#      directories the service must write to were owned by a user it is not.
#
# The toolchain lives in the BUILDER stage only. The runtime image never gains a
# compiler, which is the point of the split — an image that can build C is an
# image an attacker can build C in.

FROM node:24-slim AS builder

WORKDIR /app

# Build toolchain for native modules with no linux-x64 prebuild. Confined to this
# stage; nothing below inherits it.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./

# `scripts/` before the install, not with the rest of the source. package.json's
# `postinstall` hook runs `node scripts/patch-nsis-crash.js`, so `npm ci` against a
# context holding only package*.json dies with MODULE_NOT_FOUND -- the fourth thing
# that had never been exercised, because on a developer machine the whole repo is
# already there and the ordering never comes up.
#
# It is copied separately rather than by moving `COPY . .` up, so a source change
# still does not invalidate the dependency layer.
#
# Worth noting rather than fixing here: a postinstall hook that patches WINDOWS
# INSTALLER templates runs on every `npm ci` on every platform. In this image it
# correctly finds no app-builder-lib and does nothing.
COPY scripts ./scripts

# `--omit=dev` is the current spelling. `--only=production` is deprecated and
# npm warns on it; it worked, so nobody looked.
#
# PUPPETEER_SKIP_DOWNLOAD: puppeteer is a production dependency and its install
# script downloads a Chrome build. In the container that download fails outright,
# and succeeding would be worse -- roughly 300 MB of browser inside a governance
# server, for a capability the headless deployment does not offer.
#
# So the container ships WITHOUT browser automation, and says so rather than
# discovering it at runtime: `tools/executor.js` imports puppeteer dynamically, so
# the browser tools fail on use and nothing else is affected. Recorded as a
# platform limitation in docs/CLAIMS.md, per the rule in ROADMAP-V3 R5 that a
# non-Windows release must state what it does not have BEFORE it ships.
ENV PUPPETEER_SKIP_DOWNLOAD=1
RUN npm ci --omit=dev

COPY . .

# ── Runtime ──────────────────────────────────────────────────────────────────
FROM node:24-slim AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

# The vault is a mount point, not application state. Naming it explicitly means a
# `docker run` with no volume still writes somewhere defined rather than into the
# image's writable layer by accident.
ENV CAIRN_VAULT_DIR=/app/vault

# curl is for the healthcheck below and nothing else.
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=node:node /app /app

# Created AND owned by the user that has to write to them. `mkdir` before
# `USER node` leaves root-owned directories and a service that cannot open its
# own ledger.
RUN mkdir -p /app/vault /app/logs && chown -R node:node /app/vault /app/logs

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://localhost:3000/api/health || exit 1

CMD ["node", "bootstrap-service.js"]
