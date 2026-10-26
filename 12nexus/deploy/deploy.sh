#!/usr/bin/env bash
# Build the 12Nexus ERPNext image from this checkout, roll the compose stack
# onto it, migrate the site, and restart the assistant service.
set -euo pipefail

REPO=/srv/erpnext-fork
STACK=/srv/erpnext
SITE=erp.apps.12nexus.net
TAG=12nexus/erpnext:v16.50.0-12n

cd "$REPO"
git pull --ff-only origin 12nexus

sudo "$STACK/backup.sh"
sudo docker build -f 12nexus/Dockerfile -t "$TAG" .

cd "$STACK"
sudo docker compose up -d
sudo docker compose exec -T backend bench --site "$SITE" migrate

cd "$REPO/12nexus/assistant-bridge"
npm ci --omit=dev
sudo systemctl restart erpnext-assistant

curl -sS -o /dev/null -w "site %{http_code}\n" "https://$SITE/login"
curl -sS -o /dev/null -w "manifest %{http_code}\n" "https://$SITE/manifest.webmanifest"
