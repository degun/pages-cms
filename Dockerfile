# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim AS base
WORKDIR /app

FROM base AS build
COPY package.json package-lock.json ./
# Local fixes to installed packages, applied by the postinstall script.
COPY patches ./patches
RUN npm ci
COPY pagescms.config.ts ./
COPY plugins ./plugins
RUN npm run build

FROM base AS runner
ENV NODE_ENV=production
# The SQLite database lives on a volume mounted at /data (see docker-compose.yml).
ENV DATABASE_URL=file:/data/pagescms.db
COPY --from=build --chown=node:node /app ./
RUN mkdir -p /data && chown node:node /data
USER node

# Secrets are NOT baked into the image: pass them at runtime (env_file in docker-compose.yml).
EXPOSE 1988
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:1988/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "node_modules/.bin/pagescms migrate && exec node_modules/.bin/pagescms start --port 1988 --host 0.0.0.0"]
