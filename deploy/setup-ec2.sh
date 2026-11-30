#!/usr/bin/env bash
# One-time setup for a fresh Ubuntu EC2 instance. Run: bash deploy/setup-ec2.sh
set -euo pipefail

echo "== Checking the AP portal is reachable from this server =="
if curl -s -o /dev/null -m 15 -w "%{http_code}\n" https://registration.ap.gov.in/igrs/ppProperty; then
  echo "OK: portal reachable"
else
  echo "FAIL: portal not reachable. Is this instance in ap-south-1 (Mumbai)?"; exit 1
fi

echo "== Adding 2GB swap (helps Chromium on small instances) =="
if ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
  sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi

echo "== Installing Docker =="
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
fi

echo
echo "Done. Log out and back in (so docker works without sudo), then:"
echo "  cd ~/nyayatech-legal-opinion-backend && nano .env   # see deploy/.env.production.example"
echo "  docker compose up -d --build"
