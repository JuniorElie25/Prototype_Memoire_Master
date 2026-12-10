#!/usr/bin/env bash
# =============================================================================
# Installation de l'environnement du prototype - Ubuntu 25.04 (plucky)
# ATTENTION (PRD 2026-12-10) : 25.04 n'est plus maintenue — préférer
# Ubuntu 24.04 LTS ou 26.04 LTS pour l'environnement de test.
# Adapté de scripts/install.sh (22.04) pour 25.04 :
#   - MongoDB 7.0 via le dépôt officiel distrib "jammy" (pas de plucky ;
#     les .deb jammy fonctionnent sur plucky)
#   - Node.js 24.x LTS via NodeSource (Node 20 EOL avril 2026)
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
# Node.js 24.x LTS via NodeSource (PRD 2026-12-10 : Node 20 EOL avril 2026)
# ----------------------------------------------------------------------------
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | cut -d. -f1)" != "v24" ]]; then
  echo "==> Installation de Node.js 24.x LTS (NodeSource)..."
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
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
# Configuration Mosquitto SÉCURISÉE : TLS 8883 (1883 fermé), password_file,
# ACL par véhicule, certificats auto-signés.
# ----------------------------------------------------------------------------
echo "==> Provisionnement de Mosquitto (certs + passwd + ACL + config 8883)..."
bash scripts/setup-mosquitto.sh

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
  echo "OK (service actif, port 8883 TLS — 1883 fermé)"
else
  echo "ECHEC - vérifier systemctl status mosquitto"
fi

echo -n "Test MQTT    : "
CREDS=config/mosquitto/credentials.generated.env
CA=/etc/mosquitto/certs/ca.crt
if [[ -f "$CREDS" ]]; then
  set -a; source "$CREDS"; set +a
  M_SUB_PWD="${MOSQUITTO_PASSWORD_backend:-}"
  M_PUB_PWD="${MOSQUITTO_PASSWORD_vehicle_V1:-}"
else
  M_SUB_PWD=""; M_PUB_PWD=""
fi
mosquitto_sub -h localhost -p 8883 --cafile "$CA" -u backend -P "$M_SUB_PWD" \
  -t 'transport/V1/position' -C 1 -W 5 -q 1 &
SUBPID=$!
sleep 1
mosquitto_pub -h localhost -p 8883 --cafile "$CA" -u vehicle_V1 -P "$M_PUB_PWD" \
  -t 'transport/V1/position' -m '{"test":"pong"}' -q 1 >/dev/null 2>&1
if wait "$SUBPID" 2>/dev/null; then
  echo "OK (pub/sub TLS 8883 + ACL fonctionnels)"
else
  echo "ECHEC - test pub/sub TLS (vérifier $CREDS et journalctl -u mosquitto)"
fi

echo "========================================================="
echo ""
echo "Installation terminée. Étapes suivantes :"
echo "  1) cd backend && npm install && cp .env.example .env"
echo "     (renseigner MQTT_PASSWORD/JWT_SECRET depuis config/mosquitto/credentials.generated.env)"
echo "     puis npm start"
echo "  2) cd ../dashboard-operateur && npm install && npm run dev"
echo "     (VITE_OPERATOR_TOKEN=<jeton minté : node tools/mint-token.js --role operator>)"
echo "  3) Servir la PWA : cd ../pwa-usager && python3 -m http.server 8000"
echo "  4) Simuler un véhicule (ACL : un compte par véhicule) :"
echo "     cd ../backend && npm run simulate -- --vehicles 1 --username vehicle_V1 --password \"\$MOSQUITTO_PASSWORD_vehicle_V1\""
