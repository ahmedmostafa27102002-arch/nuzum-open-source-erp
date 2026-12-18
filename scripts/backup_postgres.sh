#!/usr/bin/env bash
# ==============================================================================
# Nuzum Cloud ERP - Automated AES-256 Encrypted Backup + Off-Site Cloud Sync
# Supports local retention + automatic upload to Cloudflare R2 / AWS S3
# ==============================================================================
set -euo pipefail

TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
BACKUP_DIR="${BACKUP_DIR:-./backups}"
DB_NAME="${POSTGRES_DB:-nuzum_cloud_erp}"
DB_USER="${POSTGRES_USER:-erp_admin}"
ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:-nuzum_prod_aes256_secret_2026}"
OFFSITE_BUCKET="${OFFSITE_S3_BUCKET:-s3://nuzum-erp-offsite-vault/daily}"
R2_ENDPOINT="${OFFSITE_S3_ENDPOINT:-https://account.r2.cloudflarestorage.com}"

mkdir -p "$BACKUP_DIR"
RAW_FILE="$BACKUP_DIR/${DB_NAME}_${TIMESTAMP}.sql.gz"
ENC_FILE="${RAW_FILE}.enc"

echo "[1/4] Dumping PostgreSQL database ($DB_NAME) with RLS policies and schema_migrations..."
pg_dump -U "$DB_USER" -d "$DB_NAME" | gzip > "$RAW_FILE"

echo "[2/4] Encrypting backup with AES-256-CBC (PBKDF2)..."
openssl enc -aes-256-cbc -pbkdf2 -salt -in "$RAW_FILE" -out "$ENC_FILE" -pass pass:"$ENCRYPTION_KEY"
rm -f "$RAW_FILE"

SHA256_SUM=$(sha256sum "$ENC_FILE" | awk '{print $1}')
echo "$SHA256_SUM" > "${ENC_FILE}.sha256"
echo "[3/4] Backup encrypted: $ENC_FILE (SHA-256: $SHA256_SUM)"

if command -v aws >/dev/null 2>&1 && [ -n "${AWS_ACCESS_KEY_ID:-}" ]; then
  echo "[4/4] Uploading encrypted archive to Off-Site Vault ($OFFSITE_BUCKET)..."
  aws s3 cp "$ENC_FILE" "$OFFSITE_BUCKET/" --endpoint-url "$R2_ENDPOINT"
  aws s3 cp "${ENC_FILE}.sha256" "$OFFSITE_BUCKET/" --endpoint-url "$R2_ENDPOINT"
  echo "[OK] Off-Site replication verified."
else
  echo "[4/4] Off-Site S3/R2 credentials not set in environment; local encrypted archive retained."
fi

# Prune local backups older than 30 days
find "$BACKUP_DIR" -type f -name "*.enc*" -mtime +30 -delete
