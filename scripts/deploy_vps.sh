#!/usr/bin/env bash
# ==============================================================================
# Nuzum Cloud ERP v4.0 - Automated Production VPS Deployment Script
# سكريبت النشر والتشغيل السحابي بنقرة واحدة على خوادم الإنتاج (Ubuntu/Debian)
# ==============================================================================

set -euo pipefail

DOMAIN="${1:-nuzum-erp.me}"
EMAIL="${2:-admin@nuzum-erp.me}"

echo "=============================================================================="
echo "🚀 Starting Nuzum Cloud ERP Production VPS Setup for [$DOMAIN]"
echo "=============================================================================="

# 1. Update OS & Install Docker if not present
if ! command -v docker &> /dev/null; then
    echo "📦 Installing Docker and Docker Compose plugin..."
    apt-get update -y
    apt-get install -y ca-certificates curl gnupg lsb-release
    mkdir -p /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" | tee /etc/apt/sources.list.d/docker.list > /dev/null
    apt-get update -y
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin certbot
fi

# 2. Check for .env.production
if [ ! -f .env.production ]; then
    echo "⚠️ .env.production not found! Generating from template..."
    cp .env.production.example .env.production
    # Generate secure cryptographic random strings
    sed -i "s/generate_at_least_32_random_characters_here/$(openssl rand -hex 24)/g" .env.production
    sed -i "s/generate_at_least_32_random_characters_for_founder_super_admin_key/$(openssl rand -hex 24)/g" .env.production
    echo "✅ .env.production initialized with high-entropy cryptographic keys."
fi

# 3. Create Certbot ACME webroot directory
mkdir -p /var/www/certbot
mkdir -p /etc/letsencrypt

# 4. Check if SSL certificate exists; if not, request via Certbot standalone
if [ ! -d "/etc/letsencrypt/live/$DOMAIN" ]; then
    echo "🔐 Requesting free Let's Encrypt SSL certificate for $DOMAIN and www.$DOMAIN..."
    certbot certonly --standalone --agree-tos --no-eff-email -m "$EMAIL" -d "$DOMAIN" -d "www.$DOMAIN" || {
        echo "⚠️ Certbot standalone request failed. Ensuring dummy/self-signed cert is in place to allow initial Nginx boot..."
        mkdir -p "/etc/letsencrypt/live/$DOMAIN"
        openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
            -keyout "/etc/letsencrypt/live/$DOMAIN/privkey.pem" \
            -out "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" \
            -subj "/CN=$DOMAIN"
    }
fi

# 5. Build and launch Docker Compose stack
echo "🏗️ Building and deploying Nuzum Cloud ERP containers..."
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build

echo ""
echo "=============================================================================="
echo "✅ Nuzum Cloud ERP is now running in production!"
echo "   Public URL: https://$DOMAIN"
echo "   Container Health: docker compose -f docker-compose.prod.yml ps"
echo "=============================================================================="

