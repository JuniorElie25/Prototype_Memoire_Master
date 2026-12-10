#!/usr/bin/env bash
# =============================================================================
# Génération d'une CA et d'un certificat serveur auto-signés pour Mosquitto
# (TLS, listener 8883). Développement uniquement — en production, utiliser
# Let's Encrypt ou une AC interne.
# Usage : sudo bash scripts/gen-certs.sh [répertoire-sortie] [CN-serveur]
# =============================================================================
set -euo pipefail

OUT_DIR="${1:-/etc/mosquitto/certs}"
CN="${2:-fleet-tracker-server}"

mkdir -p "$OUT_DIR"
cd "$OUT_DIR"

if [[ ! -f ca.key ]]; then
  echo "==> Création de l'autorité de certification (CA)..."
  openssl genrsa -out ca.key 2048
  openssl req -new -x509 -days 365 -key ca.key -out ca.crt \
    -subj "/CN=Fleet Tracker CA"
else
  echo "==> CA existante réutilisée ($OUT_DIR/ca.crt)"
fi

if [[ ! -f server.key ]]; then
  echo "==> Création du certificat serveur (CN=$CN)..."
  openssl genrsa -out server.key 2048
  openssl req -new -key server.key -out server.csr -subj "/CN=${CN}"
  openssl x509 -req -days 365 -in server.csr -CA ca.crt -CAkey ca.key \
    -CAcreateserial -out server.crt
else
  echo "==> Certificat serveur existant réutilisé ($OUT_DIR/server.crt)"
fi

chmod 600 ca.key server.key
chown -R mosquitto:mosquitto "$OUT_DIR" 2>/dev/null || true

echo "==> Certificats prêts dans $OUT_DIR"
echo "    Distribuez ca.crt aux clients MQTT (variable MQTT_CA_FILE)."
