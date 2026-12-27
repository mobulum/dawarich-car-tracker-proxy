FROM node:24-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@latest --activate
COPY package.json pnpm-workspace.yaml tsconfig.json tsconfig.build.json ./
RUN pnpm install --no-frozen-lockfile

COPY src ./src
RUN pnpm build

FROM node:24-alpine AS runner
LABEL org.opencontainers.image.title="dawarich-car-tracker-proxy" \
      org.opencontainers.image.description="Store-and-forward reverse proxy and offline SQLite buffer for self-hosted Dawarich" \
      org.opencontainers.image.source="https://github.com/mobulum/dawarich-car-tracker-proxy" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3011
ENV DATA_DIR=/data

COPY --from=builder /app/package.json ./
COPY --from=builder /app/dist ./dist

RUN mkdir -p /data && chown -R node:node /data /app
USER node

VOLUME ["/data"]
EXPOSE 3011

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/_proxy/health | grep -q '"status":"ok"' || exit 1

CMD ["node", "dist/index.js"]
