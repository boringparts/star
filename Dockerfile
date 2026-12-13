FROM ghcr.io/pnpm/pnpm:12.25.1 AS pnpm-bin

FROM node:26.14.0-bookworm-slim AS pnpm-base
ENV PNPM_HOME=/pnpm
ENV PATH="/pnpm:/pnpm/bin:${PATH}"
ENV TURBO_TELEMETRY_DISABLED=1
COPY --from=pnpm-bin /opt/pnpm /opt/pnpm
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm \
  && mkdir -p /pnpm/store/v11

FROM pnpm-base AS pruner
WORKDIR /repo
# Install only root workspace tooling (turbo) from the repo lockfile so CLI source edits do not reinstall tools.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/package.json
COPY packages/e2e/package.json ./packages/e2e/package.json
COPY packages/protocol/package.json ./packages/protocol/package.json
COPY packages/star/package.json ./packages/star/package.json
COPY packages/star-hub/package.json ./packages/star-hub/package.json
COPY packages/tooling-config/package.json ./packages/tooling-config/package.json
RUN --mount=type=cache,id=star-pnpm-store,target=/pnpm/store/v11 \
  --mount=type=cache,id=star-pnpm-cache,target=/root/.cache/pnpm \
  pnpm fetch --filter . \
  && pnpm install --frozen-lockfile --offline --filter .
COPY . .
RUN ./node_modules/.bin/turbo prune @star/api --docker

FROM pnpm-base AS builder
WORKDIR /app
COPY --from=pruner /repo/out/json/ .
RUN --mount=type=cache,id=star-pnpm-store,target=/pnpm/store/v11 \
  --mount=type=cache,id=star-pnpm-cache,target=/root/.cache/pnpm \
  pnpm fetch \
  && pnpm install --frozen-lockfile --offline
COPY --from=pruner /repo/out/full/ .
RUN --mount=type=cache,id=star-turbo-cache,target=/app/.turbo/cache \
  --mount=type=cache,id=star-pnpm-store,target=/pnpm/store/v11 \
  --mount=type=cache,id=star-pnpm-cache,target=/root/.cache/pnpm \
  ./node_modules/.bin/turbo run build --filter=@star/api \
  && pnpm --filter @star/api deploy --prod --offline /app/deploy

FROM node:26.14.0-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4310
ENV HOST=0.0.0.0
ENV STAR_HUB_DB_PATH=/data/hub.sqlite

RUN groupadd --gid 1001 nodejs \
  && useradd --uid 1001 --gid 1001 --create-home --home-dir /home/app --shell /usr/sbin/nologin app \
  && mkdir -p /data \
  && chown 1001:1001 /data

COPY --from=builder --chown=root:root /app/deploy/ ./

USER 1001:1001
EXPOSE 4310

HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '4310') + '/healthz').then(async (r) => { if (!r.ok) process.exit(1); const j = await r.json(); process.exit(j?.status === 'ok' ? 0 : 1); }).catch(() => process.exit(1))"]

CMD ["node", "dist/server.js"]
