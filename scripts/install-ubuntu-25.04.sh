#!/usr/bin/env bash
# =============================================================================
# Installation de l'environnement du prototype - Ubuntu 25.04 LTS (plucky)
# Adapté de scripts/install.sh (22.04) pour 25.04 :
#   - Node.js/npm via apt (pas NodeSource : plucky inconnu)
#   - MongoDB 7.0 via le dépôt officiel distrib "jammy" (pas de plucky ;
#     les .deb jammy fonctionnent sur plucky)
# Usage : sudo bash scripts/install-ubuntu-25.04.sh
# =============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Veuillez lancer ce script avec sudo."
  exit 1
fi

echo "==> Mise à jour du système..."
apt-get update -y
apt-get upgrade -y

# ----------------------------------------------------------------------------
# Outils de base (gnupg est requis par la clé MongoDB plus bas)
# ----------------------------------------------------------------------------
echo "==> Outils de base..."
apt-get install -y git curl jq ca-certificates gnupg

# ----------------------------------------------------------------------------
# Node.js 20 + npm 10 (paquets Ubuntu 25.04)
# ----------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "==> Installation de Node.js (paquets Ubuntu 25.04)..."
  apt-get install -y nodejs npm
fi
echo "Node.js : $(node -v)"
echo "npm     : $(npm -v)"

# ----------------------------------------------------------------------------
# MongoDB 7.0 via le dépôt officiel (distrib jammy, compatible plucky)
# ----------------------------------------------------------------------------
if ! command -v mongod >/dev/null 2>&1; then
  echo "==> Installation de MongoDB 7.0 (dépôt jammy)..."
  curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | \
    gpg --dearmor -o /usr/share/keyrings/mongodb-server-7.0.gpg
  echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] \
    https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" \
    > /etc/apt/sources.list.d/mongodb-org-7.0.list
  apt-get update -y
  apt-get install -y mongodb-org
fi

# ----------------------------------------------------------------------------
# Redis 7
# ----------------------------------------------------------------------------
if ! command -v redis-server >/dev/null 2>&1; then
  echo "==> Installation de Redis..."
  apt-get install -y redis-server
fi

# ----------------------------------------------------------------------------
# Mosquitto 2.0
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
