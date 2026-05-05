# ── Backend build stage ──
FROM node:22-slim AS builder

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src/ src/
RUN pnpm build

# ── Frontend build stage (CRO sandbox) ──
FROM node:22-slim AS frontend-builder

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app/frontend/cro
COPY frontend/cro/package.json frontend/cro/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY frontend/cro/ .
RUN pnpm build

# ── Frontend build stage (operator console) ──
FROM node:22-slim AS console-builder

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app/frontend/console
COPY frontend/console/package.json frontend/console/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY frontend/console/ .
RUN pnpm build

# ── Production stage ──
FROM node:22-slim

# Playwright Chromium system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libpango-1.0-0 libcairo2 libasound2 libxshmfence1 \
    fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

# Copy compiled JS from builder
COPY --from=builder /app/dist/ dist/

# Copy frontend build output
COPY --from=frontend-builder /app/frontend/cro/dist/ frontend/cro/dist/
COPY --from=console-builder /app/frontend/console/dist/ frontend/console/dist/

# Install Playwright Chromium binary
RUN npx playwright install chromium

# Screenshot storage — mount a volume here for persistence
RUN mkdir -p /app/storage/screenshots
VOLUME /app/storage/screenshots

ENV NODE_ENV=production
ENV SCREENSHOT_ROOT=/app/storage/screenshots
ENV UI_DIST_DIR=/app/frontend/cro/dist
ENV CONSOLE_DIST_DIR=/app/frontend/console/dist

EXPOSE 3000

CMD ["node", "dist/index.js", "serve", "-p", "3000"]
