#!/usr/bin/env bash
# ==============================================================================
# Nuzum Cloud ERP v4.0 - Production Cloud VPS & SSL Auto-Provisioning Script
# Target OS: Ubuntu 22.04 / 24.04 LTS or Debian 12
# ==============================================================================
set -euo pipefail

DOMAIN="${1:-erp.example.com}"
ADMIN_EMAIL="${2:-admin@${DOMAIN}}"
APP_DIR="${APP_DIR:-$(pwd)}"

echo "======================================================================"
echo " Nuzum Cloud ERP v4.0 - Production VPS & SSL Provisioning"
echo " Domain: $DOMAIN | Admin Email: $ADMIN_EMAIL"
echo "======================================================================"

if [ "$(id -u)" -ne 0 ]; then
  echo "[INFO] Running in non-root verification/generation mode (use sudo on target VPS for system packages)."
  NON_ROOT_MODE=1
else
  NON_ROOT_MODE=0
fi

ENV_PROD_FILE="${APP_DIR}/.env.production"
KEYS_DIR="${APP_DIR}/keys"
mkdir -p "$KEYS_DIR"

if [ ! -f "${KEYS_DIR}/license_ed25519_private.pem" ]; then
  echo "[1/6] Generating Ed25519 cryptographic keypair for LicenseGuard..."
  openssl genpkey -algorithm ED25519 -out "${KEYS_DIR}/license_ed25519_private.pem"
  openssl pkey -in "${KEYS_DIR}/license_ed25519_private.pem" -pubout -out "${KEYS_DIR}/license_ed25519_public.pem"
  chmod 600 "${KEYS_DIR}/license_ed25519_private.pem"
fi

if [ ! -f "$ENV_PROD_FILE" ]; then
  echo "[2/6] Generating hardened .env.production with 256-bit random secrets..."
  DB_ADMIN_PASS=$(openssl rand -hex 24)
  DB_APP_PASS=$(openssl rand -hex 32)
  JWT_SEC=$(openssl rand -hex 32)
  CSRF_SEC=$(openssl rand -hex 32)
  WH_SEC=$(openssl rand -hex 32)
  MOY_SEC=$(openssl rand -hex 32)
  STR_SEC=$(openssl rand -hex 32)
  PAY_SEC=$(openssl rand -hex 32)
  BACKUP_SEC=$(openssl rand -hex 32)
  PRIV_PEM_SINGLE=$(awk 'NF {sub(/\r/, ""); printf "%s\\n",$0;}' "${KEYS_DIR}/license_ed25519_private.pem")
  PUB_PEM_SINGLE=$(awk 'NF {sub(/\r/, ""); printf "%s\\n",$0;}' "${KEYS_DIR}/license_ed25519_public.pem")

  cat > "$ENV_PROD_FILE" <<EOF
NODE_ENV=production
PORT=4000
COOKIE_SECURE=true
DOMAIN=${DOMAIN}
FRONTEND_ORIGIN=https://${DOMAIN}

# PostgreSQL Admin (Migrations Only) & RLS-Restricted Application Role (nuzum_app)
POSTGRES_DB=nuzum_cloud_erp
POSTGRES_USER=erp_admin
POSTGRES_PASSWORD=${DB_ADMIN_PASS}
APP_DB_USER=nuzum_app
APP_DB_PASSWORD=${DB_APP_PASS}
DATABASE_URL=postgres://nuzum_app:${DB_APP_PASS}@postgres:5432/nuzum_cloud_erp
MIGRATION_DATABASE_URL=postgres://erp_admin:${DB_ADMIN_PASS}@postgres:5432/nuzum_cloud_erp
DB_POOL_MAX=40
AUTO_RUN_MIGRATIONS=true

# Cryptographic Security Secrets
JWT_SECRET=${JWT_SEC}
CSRF_SECRET=${CSRF_SEC}
WEBHOOK_HMAC_SECRET=${WH_SEC}
MOYASAR_WEBHOOK_SECRET=${MOY_SEC}
STRIPE_WEBHOOK_SECRET=${STR_SEC}
PAYMOB_HMAC_SECRET=${PAY_SEC}
WEBHOOK_ENFORCE_HMAC=true
BACKUP_ENCRYPTION_KEY=${BACKUP_SEC}

# Ed25519 Asymmetric License Signing Keys
LICENSE_PRIVATE_KEY_PEM="${PRIV_PEM_SINGLE}"
LICENSE_PUBLIC_KEY_PEM="${PUB_PEM_SINGLE}"

# Official Tax Authority Credentials (Saudi ZATCA Phase 2 & Egyptian ETA v1.0)
ZATCA_CSID_TOKEN=replace_with_zatca_fatoora_csid_token
ETA_ID_SRV_URL=https://id.eta.gov.eg/connect/token
ETA_API_BASE_URL=https://api.invoicing.eta.gov.eg/api/v1.0
ETA_CLIENT_ID=replace_with_eta_client_id
ETA_CLIENT_SECRET=replace_with_eta_client_secret
ETA_SIGNER_BRIDGE_URL=
EOF
  chmod 600 "$ENV_PROD_FILE"
  echo "[OK] Created $ENV_PROD_FILE"
else
  echo "[2/6] Existing $ENV_PROD_FILE detected; preserving secrets."
fi

if [ "$NON_ROOT_MODE" -eq 1 ]; then
  echo "[OK] Cryptographic keys and .env.production generated successfully."
  echo "To complete OS firewall, Docker, and Let's Encrypt SSL setup on your Ubuntu VPS, run:"
  echo "  sudo bash scripts/provision_vps_ssl.sh $DOMAIN $ADMIN_EMAIL"
  exit 0
fi

echo "[3/6] Applying Linux kernel sysctl tuning (/etc/sysctl.d/99-nuzum-erp.conf)..."
cat > /etc/sysctl.d/99-nuzum-erp.conf <<EOF
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
net.ipv4.ip_local_port_range = 10240 65535
net.ipv4.tcp_tw_reuse = 1
vm.swappiness = 10
fs.file-max = 2097152
EOF
sysctl --system >/dev/null

echo "[4/6] Installing UFW, Fail2Ban, Certbot, and Docker..."
apt-get update -y
apt-get install -y ufw fail2ban certbot curl ca-certificates gnupg openssl gzip

if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
systemctl enable --now fail2ban

echo "[5/6] Configuring Nginx SSL for ${DOMAIN} and obtaining Let's Encrypt certificate..."
mkdir -p /var/www/certbot /etc/letsencrypt
sed "s/erp.example.com/${DOMAIN}/g" "${APP_DIR}/nginx/nginx.ssl.conf" > "${APP_DIR}/nginx/nginx.prod.active.conf"

if [ ! -d "/etc/letsencrypt/live/${DOMAIN}" ]; then
  certbot certonly --standalone --non-interactive --agree-tos -m "$ADMIN_EMAIL" -d "$DOMAIN" || \
    echo "[WARN] Certbot standalone skipped (verify DNS A record points to this VPS IP)."
fi

echo "[6/6] Registering Cron jobs for SSL renewal and daily 02:00 AM AES-256 DB backups..."
cat > /etc/cron.d/nuzum-erp-maintenance <<EOF
0 2 * * * root cd ${APP_DIR} && bash scripts/backup_postgres.sh >> /var/log/nuzum_backup.log 2>&1
15 3 * * * root certbot renew --quiet --deploy-hook "docker compose -f ${APP_DIR}/docker-compose.prod.yml exec -T frontend nginx -s reload"
EOF
chmod 644 /etc/cron.d/nuzum-erp-maintenance

echo "======================================================================"
echo " [SUCCESS] VPS Provisioned! Launch production stack with:"
echo "   bash deploy.sh --prod"
echo "======================================================================"
