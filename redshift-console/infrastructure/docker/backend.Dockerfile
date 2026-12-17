# Multi-stage image for the API and worker (select with --target api|worker).
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY . .
# Install scripts are not executed; Prisma downloads its query engine during `prisma generate`.
RUN npm ci --ignore-scripts \
 && npm run build:backend \
 && rm -rf apps/web packages/ui packages/api-client

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 app
ENV NODE_ENV=production
COPY --from=build --chown=app /app /app
USER app

FROM runtime AS migrate
CMD ["node", "packages/database/dist/cli.js", "up"]

FROM runtime AS worker
CMD ["node", "apps/worker/dist/main.js"]

FROM runtime AS api
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:3000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/dist/main.js"]
