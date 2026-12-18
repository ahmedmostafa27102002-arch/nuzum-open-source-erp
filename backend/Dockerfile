# Nuzum Cloud ERP v4.0 — Backend production image
# Builds from TypeScript source so the image never ships a stale backend/dist.

FROM node:24-alpine AS builder
WORKDIR /repo
COPY scripts/compile_ts_build.js ./scripts/compile_ts_build.js
COPY backend/src ./backend/src
RUN node scripts/compile_ts_build.js

FROM node:24-alpine
WORKDIR /app
RUN apk add --no-cache wget
COPY backend/package.json ./
RUN npm install --omit=dev
COPY --from=builder /repo/backend/dist ./dist
COPY database ./database
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4000
ENV DATABASE_DIR=/app/database
EXPOSE 4000
CMD ["node", "dist/server.js"]
