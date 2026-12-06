# Build with the REPO ROOT as context (the agent lives in a pnpm workspace):
#
#   docker build -f apps/agent/Dockerfile -t testa-agent .
#   fly deploy -c apps/agent/fly.toml --dockerfile apps/agent/Dockerfile --ignorefile apps/agent/Dockerfile.dockerignore .
#
# Stages: deps -> backend / CRO frontend / console frontend builders -> runtime.

# ── Shared base ──
FROM node:22-slim AS base
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
WORKDIR /repo

# ── Dependency install (cached until a manifest or the lockfile changes) ──
# Only the agent and its two frontends are installed from the root lockfile.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/agent/package.json apps/agent/package.json
COPY apps/agent/frontend/cro/package.json apps/agent/frontend/cro/package.json
COPY apps/agent/frontend/console/package.json apps/agent/frontend/console/package.json
RUN pnpm install --frozen-lockfile \
    --filter @testa-platform/agent \
    --filter testa-cro-frontend \
    --filter testa-console-frontend

# ── Backend build stage ──
FROM deps AS builder
COPY apps/agent/tsconfig.json apps/agent/tsconfig.json
COPY apps/agent/src apps/agent/src
RUN pnpm --filter @testa-platform/agent build \
    && pnpm --filter @testa-platform/agent deploy --prod --legacy /out

# ── Frontend build stage (CRO sandbox) ──
FROM deps AS frontend-builder
COPY apps/agent/frontend/cro apps/agent/frontend/cro
RUN pnpm --filter testa-cro-frontend build

# ── Frontend build stage (operator console) ──
FROM deps AS console-builder
COPY apps/agent/frontend/console apps/agent/frontend/console
RUN pnpm --filter testa-console-frontend build

# ── Production stage ──
FROM node:22-slim

# Playwright Chromium system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libpango-1.0-0 libcairo2 libasound2 libxshmfence1 \
    fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Production node_modules (pnpm deploy output) + package.json
COPY --from=builder /out/node_modules/ node_modules/
COPY --from=builder /out/package.json package.json

# Copy compiled JS from builder
COPY --from=builder /repo/apps/agent/dist/ dist/

# Copy frontend build output
COPY --from=frontend-builder /repo/apps/agent/frontend/cro/dist/ frontend/cro/dist/
COPY --from=console-builder /repo/apps/agent/frontend/console/dist/ frontend/console/dist/

# Install Playwright Chromium (full build, which pages mode needs for its
# cookie-free profile, plus the headless shell) and its system libraries.
RUN node_modules/.bin/playwright install --with-deps chromium

# Screenshot storage — mount a volume here for persistence
RUN mkdir -p /app/storage/screenshots
VOLUME /app/storage/screenshots

ENV NODE_ENV=production
ENV SCREENSHOT_ROOT=/app/storage/screenshots
ENV UI_DIST_DIR=/app/frontend/cro/dist
ENV CONSOLE_DIST_DIR=/app/frontend/console/dist

EXPOSE 3000

CMD ["node", "dist/index.js", "serve", "-p", "3000"]
