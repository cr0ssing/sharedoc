# Production image: the server (API + WebSocket rooms) serving the built web app on one port.
# Build from the repository root:  docker build -t sharedoc .
# Configuration is read from the environment at runtime (see .env.example and docker-compose.yaml).

ARG NODE_VERSION=24.24.0

FROM node:${NODE_VERSION}-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN npm install -g pnpm@12.30.1
WORKDIR /repo
# Manifests first, so the dependency layers stay cached until they change.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/cli/package.json packages/cli/
# pnpm applies these while installing (patchedDependencies in pnpm-workspace.yaml).
COPY patches patches

FROM base AS web
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@sharedoc/web..."
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @sharedoc/web build

FROM base AS server-deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@sharedoc/server..."

FROM node:${NODE_VERSION}-alpine AS runner
ENV NODE_ENV=production
ENV PORT=4747
WORKDIR /app
# The server runs its TypeScript sources directly (Node type stripping), so the workspace layout is
# kept: node_modules/@sharedoc/shared links to packages/shared, outside node_modules.
COPY --from=server-deps /repo/node_modules node_modules
COPY --from=server-deps /repo/apps/server/node_modules apps/server/node_modules
COPY --from=server-deps /repo/packages/shared/node_modules packages/shared/node_modules
COPY package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/shared/src packages/shared/src
COPY apps/server/package.json apps/server/
COPY apps/server/src apps/server/src
COPY --from=web /repo/apps/web/dist apps/web/dist
USER node
EXPOSE 4747
# Healthy only while Postgres and S3 answer and the web app is served (`/api/health` returns 503 otherwise).
# --start-interval needs Docker Engine 25+ at runtime (older engines ignore it).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4747/api/health >/dev/null || exit 1
CMD ["node", "apps/server/src/index.ts"]
