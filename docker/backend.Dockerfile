# =============================================================================
# Backend image — multi-stage
#
# Build context is the REPOSITORY ROOT (npm workspaces need the root lockfile),
# so paths below are relative to the repo root, not to docker/.
# =============================================================================

# ---- Stage 1: dependencies --------------------------------------------------
# Separated from the build so that a source-only change reuses the cached
# npm install layer. Reordering these stages is the single biggest factor in
# CI build time.
FROM node:22.8.0-alpine AS deps

WORKDIR /app

# Only the manifests, so this layer invalidates on dependency changes alone.
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

# `npm ci` not `npm install`: installs exactly the lockfile and fails if
# package.json and the lockfile disagree. `npm install` would silently resolve
# a newer transitive version, which means the image differs from what CI tested.
RUN npm ci --workspace=backend --include-workspace-root


# ---- Stage 2: build ---------------------------------------------------------
FROM node:22.8.0-alpine AS build

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/backend/node_modules ./backend/node_modules
COPY package.json package-lock.json ./
COPY backend ./backend

WORKDIR /app/backend

# Typecheck is part of the image build, not only of CI. An image that does not
# compile must never be publishable, regardless of which pipeline built it.
RUN npm run typecheck && npm run build


# ---- Stage 3: production dependencies --------------------------------------
# devDependencies (typescript, vitest, eslint) are ~200MB and are attack
# surface in a running container. Reinstalled clean rather than pruned, because
# `npm prune` leaves the tree it started from.
FROM node:22.8.0-alpine AS prod-deps

WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/
RUN npm ci --workspace=backend --include-workspace-root --omit=dev


# ---- Stage 4: runtime -------------------------------------------------------
FROM node:22.8.0-alpine AS runtime

# dumb-init is PID 1. Node does not reap zombies and does not forward signals
# to children when run as PID 1, so without an init the SIGTERM that starts
# graceful shutdown may never arrive — and every deploy becomes a hard kill
# after the termination grace period, dropping in-flight requests.
RUN apk add --no-cache dumb-init=~1.2

ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false

WORKDIR /app

# The base image ships an unprivileged `node` user (uid 1000). Running as root
# means a container escape starts as root on the host.
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=prod-deps /app/backend/node_modules ./backend/node_modules
COPY --chown=node:node --from=build /app/backend/dist ./backend/dist
COPY --chown=node:node --from=build /app/backend/src/infrastructure/db/migrations ./backend/dist/infrastructure/db/migrations
COPY --chown=node:node backend/package.json ./backend/

USER node

WORKDIR /app/backend

EXPOSE 3000

# No HEALTHCHECK instruction: Kubernetes uses the readiness/liveness probes in
# the manifests instead, and a Docker-level healthcheck would duplicate them
# with different semantics and no way to keep the two in sync.

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/index.js"]
