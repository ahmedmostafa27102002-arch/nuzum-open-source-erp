# ==============================================================================
# Nuzum Cloud ERP v4.0 - Universal Production Container
# Compatible with Render, Railway, Fly.io, and Cloud VPS
# ==============================================================================

FROM node:20-alpine AS builder
WORKDIR /app

# Copy dependency manifests and install
COPY package*.json ./
COPY backend/package*.json ./backend/
RUN npm install --prefix backend

# Copy source code and build hermetic bundles
COPY . .
RUN node scripts/compile_ts_build.js
RUN node scripts/build_frontend_bundle.js

# Production Runtime Stage
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4000

COPY package*.json ./
COPY backend/package*.json ./backend/
RUN npm install --prefix backend --omit=dev

COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/frontend/dist ./frontend/dist
COPY database ./database
COPY scripts ./scripts

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:4000/api/v1/health || exit 1

CMD ["node", "backend/dist/server.js"]
