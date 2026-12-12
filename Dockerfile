FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
COPY web ./web
RUN npm run build && npm run build:web && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production WEB_ROOT=/app/dist-web
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-web ./dist-web
COPY package.json ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
# Telemetry loads first so it can instrument http, fastify, mongodb and ioredis; it's off without OTEL_EXPORTER_OTLP_ENDPOINT.
CMD ["node", "--import", "./dist/telemetry.js", "dist/server.js"]
