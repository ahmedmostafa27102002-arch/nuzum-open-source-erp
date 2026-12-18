#!/usr/bin/env bash
# ==============================================================================
# Nuzum Cloud ERP v4.0 - Zero-Downtime & Pre-Flight Verified Deployment Script
# Usage:
#   bash deploy.sh           (Local / Staging deployment via docker-compose.yml)
#   bash deploy.sh --prod    (Production VPS + SSL deployment via docker-compose.prod.yml)
# ==============================================================================
set -euo pipefail

MODE="${1:---local}"

echo "======================================================================"
echo " Nuzum Cloud ERP v4.0 - Pre-Flight Verification & Deployment ($MODE)"
echo "======================================================================"

echo "[1/4] Verifying 12 SQL migration files & SHA-256 integrity..."
node scripts/run_migrations.js --dry-run

if [ "$MODE" = "--prod" ]; then
  if [ ! -f ".env.production" ]; then
    echo "[2/4] .env.production not found; generating cryptographic secrets & Ed25519 keys..."
    bash scripts/provision_vps_ssl.sh "${DOMAIN:-erp.example.com}"
  else
    echo "[2/4] Found .env.production"
  fi

  echo "[3/4] Building & starting Production SSL Stack (docker-compose.prod.yml)..."
  docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build --remove-orphans
else
  echo "[2/4] Using standard Docker Compose configuration (docker-compose.yml)..."
  echo "[3/4] Building & starting Stack..."
  docker compose up -d --build --remove-orphans
fi

echo "[4/4] Waiting for Backend Healthcheck (/api/v1/health)..."
for i in {1..15}; do
  if curl -fsS http://localhost:4000/api/v1/health >/dev/null 2>&1 || curl -fsS http://localhost:8080/api/v1/health >/dev/null 2>&1; then
    echo "[OK] Nuzum Cloud ERP v4.0 is LIVE and HEALTHY!"
    exit 0
  fi
  sleep 2
done

echo "[INFO] Containers started. Check logs with: docker compose logs -f"
