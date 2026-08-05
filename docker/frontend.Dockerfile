# =============================================================================
# Frontend image — build with Node, serve with nginx.
#
# Build context is the REPOSITORY ROOT (npm workspaces need the root lockfile).
# =============================================================================

FROM node:22.8.0-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY frontend/package.json ./frontend/
COPY backend/package.json ./backend/
RUN npm ci --workspace=frontend --include-workspace-root

COPY frontend ./frontend
WORKDIR /app/frontend

# VITE_ variables are INLINED into the bundle at build time, so the API origin
# is baked in here rather than read at runtime. Anything prefixed VITE_ is
# public by construction — never put a secret behind that prefix.
ARG VITE_API_BASE_URL=""
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL

RUN npm run build


# ---- Runtime: nginx, unprivileged ------------------------------------------
# nginxinc/nginx-unprivileged runs as uid 101 and binds 8080, so no root and no
# CAP_NET_BIND_SERVICE is needed. The stock nginx image needs root to bind :80.
FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime

COPY --from=build /app/frontend/dist /usr/share/nginx/html
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080
