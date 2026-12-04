#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"
INFRA_DIR="${INFRA_DIR:-$HOME/infra/reverse-proxy}"
SERVICE_FILE="/etc/systemd/system/server-dashboard.service"
CLEANUP_SERVICE_FILE="/etc/systemd/system/server-dashboard-cleanup.service"
CLEANUP_TIMER_FILE="/etc/systemd/system/server-dashboard-cleanup.timer"

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
command -v docker >/dev/null || fail 'Install Docker Engine first.'
docker compose version >/dev/null || fail 'Install Docker Compose v2 first.'
command -v node >/dev/null || fail 'Install Node.js 22 or newer first.'
[[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]] || fail 'Node.js 22 or newer is required.'
[[ -f "$ENV_FILE" ]] || fail "Create $ENV_FILE from .env.example first."
[[ -d "$INFRA_DIR/conf.d" && -f "$INFRA_DIR/compose.yaml" ]] || fail "Reverse proxy is missing at $INFRA_DIR."

# shellcheck disable=SC1090
source "$ENV_FILE"
for variable in ADMIN_PASSWORD SESSION_SECRET ENCRYPTION_KEY PUBLIC_IP DASHBOARD_DOMAIN SHARED_DB_PASSWORD; do
  [[ -n "${!variable:-}" ]] || fail "$variable must be set in .env"
done
[[ "$(printf %s "$ENCRYPTION_KEY" | base64 -d | wc -c)" -eq 32 ]] || fail 'ENCRYPTION_KEY must decode to exactly 32 bytes.'
[[ "$DASHBOARD_DOMAIN" =~ ^[a-z0-9.-]+$ ]] || fail 'DASHBOARD_DOMAIN is invalid.'

mkdir -p "$ROOT/data/logs"
chmod 700 "$ROOT/data" "$ROOT/data/logs"
chmod 600 "$ENV_FILE"

docker network inspect proxy >/dev/null 2>&1 || docker network create proxy >/dev/null
docker network inspect "${SHARED_DB_NETWORK:-server-dashboard-db}" >/dev/null 2>&1 || docker network create "${SHARED_DB_NETWORK:-server-dashboard-db}" >/dev/null
# Nginx is a container, so it reaches this host via the bridge gateway rather than loopback.
GATEWAY="$(docker network inspect proxy -f '{{(index .IPAM.Config 0).Gateway}}')"

if ! docker container inspect "${SHARED_DB_CONTAINER:-server-dashboard-postgres}" >/dev/null 2>&1; then
  docker run -d --name "${SHARED_DB_CONTAINER:-server-dashboard-postgres}" --restart unless-stopped \
    --network "${SHARED_DB_NETWORK:-server-dashboard-db}" \
    -e "POSTGRES_USER=${SHARED_DB_USER:-dashboard_admin}" \
    -e "POSTGRES_PASSWORD=$SHARED_DB_PASSWORD" \
    -e "POSTGRES_DB=${SHARED_DB_NAME:-dashboard}" \
    -v server-dashboard-postgres:/var/lib/postgresql/data postgres:17-alpine >/dev/null
fi

sudo tee "$SERVICE_FILE" >/dev/null <<SERVICE
[Unit]
Description=Server Dashboard
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$ROOT
EnvironmentFile=$ENV_FILE
Environment=HOST=$GATEWAY
Environment=PORT=3100
Environment=APPS_DIR=$HOME/apps
Environment=INFRA_DIR=$INFRA_DIR
ExecStart=$(command -v node) src/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
SERVICE

sudo systemctl daemon-reload
sudo systemctl enable --now server-dashboard

sudo tee "$CLEANUP_SERVICE_FILE" >/dev/null <<SERVICE
[Unit]
Description=Prune unused Docker image and old build cache
After=docker.service

[Service]
Type=oneshot
User=$USER
WorkingDirectory=$ROOT
ExecStart=$ROOT/scripts/cleanup.sh
SERVICE
sudo tee "$CLEANUP_TIMER_FILE" >/dev/null <<TIMER
[Unit]
Description=Weekly Server Dashboard Docker cleanup

[Timer]
OnCalendar=weekly
Persistent=true

[Install]
WantedBy=timers.target
TIMER
sudo systemctl daemon-reload
sudo systemctl enable --now server-dashboard-cleanup.timer

HTTP_CONF="$INFRA_DIR/conf.d/$DASHBOARD_DOMAIN.conf"
cat > "$HTTP_CONF" <<CONF
limit_req_zone \$binary_remote_addr zone=server_dashboard_login:10m rate=5r/m;

server {
    listen 80;
    server_name $DASHBOARD_DOMAIN;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / {
        proxy_pass http://host.docker.internal:3100;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
CONF

# The Nginx container reaches the host through its proxy-network gateway.
sed -i "s|host.docker.internal|$GATEWAY|" "$HTTP_CONF"
docker exec global-nginx nginx -t
docker exec global-nginx nginx -s reload

docker compose -f "$INFRA_DIR/compose.yaml" run --rm --entrypoint certbot certbot certonly --keep-until-expiring \
  --webroot -w /var/www/certbot -d "$DASHBOARD_DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email

cat > "$HTTP_CONF" <<CONF
server {
    listen 80;
    server_name $DASHBOARD_DOMAIN;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 443 ssl;
    server_name $DASHBOARD_DOMAIN;
    ssl_certificate /etc/letsencrypt/live/$DASHBOARD_DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$DASHBOARD_DOMAIN/privkey.pem;
    location = /api/login {
        limit_req zone=server_dashboard_login burst=2 nodelay;
        limit_req_status 429;
        proxy_pass http://$GATEWAY:3100;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
    location / {
        proxy_pass http://$GATEWAY:3100;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
CONF
docker exec global-nginx nginx -t
docker exec global-nginx nginx -s reload
printf 'Dashboard ready at https://%s\n' "$DASHBOARD_DOMAIN"
