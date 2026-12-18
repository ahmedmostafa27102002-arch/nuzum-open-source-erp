#!/usr/bin/env bash
# ==============================================================================
# Nuzum Cloud ERP - Disaster Recovery & AES-256 Backup Restore Utility (v3.4)
# Verifies SHA-256 integrity before decrypting and restoring into PostgreSQL
# ==============================================================================
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <path-to-backup.sql.gz.enc>"
  exit 1
fi

ENC_FILE="$1"
SHA_FILE="${ENC_FILE}.sha256"
DB_NAME="${POSTGRES_DB:-nuzum_cloud_erp}"
DB_USER="${POSTGRES_USER:-erp_admin}"
ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:-nuzum_prod_aes256_secret_2026}"

if [ ! -f "$ENC_FILE" ]; then
  echo "[ERROR] Encrypted backup file not found: $ENC_FILE"
  exit 1
fi

if [ -f "$SHA_FILE" ]; then
  echo "[1/3] Verifying SHA-256 integrity checksum..."
  EXPECTED_SHA=$(cat "$SHA_FILE" | tr -d '[:space:]')
  ACTUAL_SHA=$(sha256sum "$ENC_FILE" | awk '{print $1}')
  if [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
    echo "[FATAL] SHA-256 checksum mismatch! Expected $EXPECTED_SHA, got $ACTUAL_SHA"
    exit 1
  fi
  echo "[OK] SHA-256 integrity verified ($ACTUAL_SHA)."
else
  echo "[WARN] No .sha256 file found alongside $ENC_FILE; proceeding with decryption..."
fi

echo "[2/3] Decrypting AES-256-CBC (PBKDF2) archive and restoring into PostgreSQL ($DB_NAME)..."
openssl enc -d -aes-256-cbc -pbkdf2 -in "$ENC_FILE" -pass pass:"$ENCRYPTION_KEY" | gunzip | psql -U "$DB_USER" -d "$DB_NAME"

echo "[3/3] Disaster recovery restore completed successfully for $DB_NAME."
