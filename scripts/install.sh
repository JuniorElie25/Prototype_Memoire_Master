#!/usr/bin/env bash
# =============================================================================
# Installation de l'environnement du prototype - Ubuntu 22.04 LTS
# Node.js 20.x, MongoDB 7.0, Redis 7.x, Mosquitto 2.0.x, Git
# Usage : sudo bash scripts/install.sh   (ou bash scripts/install.sh avec sudo)
# =============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Veuillez lancer ce script avec sudo."
  exit 1
fi

UBUNTU_CODENAME=$(lsb_release -cs)   # jammy
echo "==> Mise à jour des paquets..."
apt-get update -y

echo "==> Paquets de base..."
apt-get install -y ca-certificates curl gnupg lsb-release wget software-properties-common

# ----------------------------------------------------------------------------
# Git
# ----------------------------------------------------------------------------
if ! command -v git >/dev/null 2>&1; then
  echo "==> Installation de Git..."
  apt-get install -y git
fi

# ----------------------------------------------------------------------------
# Node.js 20.x via NodeSource
# ----------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "==> Installation de Node.js 20.x (NodeSource)..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

# ----------------------------------------------------------------------------
# MongoDB 7.0
# ----------------------------------------------------------------------------
if ! command -v mongod >/dev/null 2>&1; then
  echo "==> Installation de MongoDB 7.0..."
  curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | \
    gpg --dearmor -o /usr/share/keyrings/mongodb-server-7.0.gpg
  echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] \
    https://repo.mongodb.org/apt/ubuntu ${UBUNTU_CODENAME}/mongodb-org/7.0 multiverse" \
    > /etc/apt/sources.list.d/mongodb-org-7.0.list
  apt-get update -y
  apt-get install -y mongodb-org
fi

# ----------------------------------------------------------------------------
# Redis 7.x
# ----------------------------------------------------------------------------
if ! command -v redis-server >/dev/null 2>&1; then
  echo "==> Installation de Redis..."
  apt-get install -y redis-server
fi

# ----------------------------------------------------------------------------
# Mosquitto 2.0.x
# ----------------------------------------------------------------------------
if ! command -v mosquitto >/dev/null 2>&1; then
  echo "==> Installation de Mosquitto..."
  apt-get install -y mosquitto mosquitto-clients
fi

# ----------------------------------------------------------------------------
# Configuration Mosquitto (dev) : listener 1883 + persistence
# ----------------------------------------------------------------------------
if [[ -f "config/mosquitto.conf" ]]; then
  echo "==> Copie de config/mosquitto.conf vers /etc/mosquitto/conf.d/..."
  cp config/mosquitto.conf /etc/mosquitto/conf.d/prototype.conf
else
  echo "Attention : config/mosquitto.conf introuvable - mosquitto gardera la config par défaut."
fi

# ----------------------------------------------------------------------------
# Démarrage et activation des services
# ----------------------------------------------------------------------------
echo "==> Démarrage des services..."
systemctl enable --now mongod || true
systemctl enable --now redis-server || true
systemctl enable --now mosquitto || true

# ----------------------------------------------------------------------------
# Vérifications
# ----------------------------------------------------------------------------
echo ""
echo "===================== VÉRIFICATIONS ====================="

echo -n "Node.js      : "; node -v || echo "ECHEC"
echo -n "npm          : "; npm -v || echo "ECHEC"

echo -n "MongoDB      : "
if mongosh --quiet --eval "db.runCommand({ping:1}).ok" >/dev/null 2>&1; then
  echo "OK (ping réussi)"
else
  echo "ECHEC - vérifier systemctl status mongod"
fi

echo -n "Redis        : "
if [[ "$(redis-cli ping 2>/dev/null)" == "PONG" ]]; then
  echo "OK (PONG)"
else
  echo "ECHEC - vérifier systemctl status redis-server"
fi

echo -n "Mosquitto    : "
if systemctl is-active --quiet mosquitto; then
  echo "OK (service actif, port 1883)"
else
  echo "ECHEC - vérifier systemctl status mosquitto"
fi

echo -n "Test MQTT    : "
TMP_TOPIC="prototype/install-test/$$"
mosquitto_sub -t "$TMP_TOPIC" -C 1 -W 5 -o -q 1 &
SUBPID=$!
sleep 1
mosquitto_pub -t "$TMP_TOPIC" -m "pong" -q 1 >/dev/null 2>&1
if wait "$SUBPID" 2>/dev/null; then
  echo "OK (pub/sub fonctionnel)"
else
  echo "ECHEC - test pub/sub"
fi

echo "========================================================="
echo ""
echo "Installation terminée. Étapes suivantes :"
echo "  1) cd backend && npm install && cp .env.example .env && npm start"
echo "  2) cd ../dashboard-operateur && npm install && npm run dev"
echo "  3) Servir la PWA : cd ../pwa-usager && python3 -m http.server 8000"
echo "  4) Simuler des véhicules : cd ../backend && npm run simulate -- --vehicles 5"
