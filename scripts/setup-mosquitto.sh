#!/usr/bin/env bash
# =============================================================================
# Provisionnement du broker Mosquitto SÉCURISÉ :
#   1. certificats TLS (scripts/gen-certs.sh)
#   2. utilisateurs + mots de passe (/etc/mosquitto/passwd)
#   3. ACL par véhicule (/etc/mosquitto/acl, depuis config/mosquitto/acl)
#   4. copie de la config (/etc/mosquitto/conf.d/prototype.conf)
#   5. redémarrage du service
#
# Mots de passe : fournis via l'environnement MOSQUITTO_PASSWORD_<user>
# (ex. MOSQUITTO_PASSWORD_backend=... MOSQUITTO_PASSWORD_vehicle_V1=...), sinon
# générés aléatoirement et écrits dans config/mosquitto/credentials.generated.env
# (chmod 600, ignoré par git).
#
# Usage : sudo bash scripts/setup-mosquitto.sh
# =============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Veuillez lancer ce script avec sudo."
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CERTS_DIR=/etc/mosquitto/certs
PASSWD_FILE=/etc/mosquitto/passwd
CREDS_OUT="$ROOT/config/mosquitto/credentials.generated.env"

# Utilisateurs : backend + probe + un compte par véhicule (vehicle_V1..V5)
VEHICLE_IDS=$(node -p "JSON.parse(require('fs').readFileSync('$ROOT/config/vehicles.json','utf8')).vehicles.map(v => v.id).join(' ')")
USERS="backend probe"
for vid in $VEHICLE_IDS; do
  USERS="$USERS vehicle_${vid}"
done

echo "==> 1/5 Certificats TLS..."
bash "$ROOT/scripts/gen-certs.sh" "$CERTS_DIR"

echo "==> 2/5 Utilisateurs et mots de passe..."
: > "$CREDS_OUT"
chmod 600 "$CREDS_OUT"
for user in $USERS; do
  var="MOSQUITTO_PASSWORD_${user}"
  pass="${!var:-}"
  if [[ -z "$pass" ]]; then
    pass=$(openssl rand -hex 24)
    echo "$var=$pass" >> "$CREDS_OUT"
    echo "    $user : mot de passe généré (voir $CREDS_OUT)"
  else
    echo "    $user : mot de passe fourni par l'environnement"
  fi
  if [[ ! -f "$PASSWD_FILE" ]]; then
    mosquitto_passwd -b -c "$PASSWD_FILE" "$user" "$pass"
  else
    mosquitto_passwd -b "$PASSWD_FILE" "$user" "$pass"
  fi
done
# Notes d'utilisation pour le backend (.env)
{
  echo "# Généré par scripts/setup-mosquitto.sh — NE PAS COMMITTER (gitignored)"
  echo "MQTT_URL=mqtts://localhost:8883"
  echo "MQTT_USERNAME=backend"
  echo "MQTT_PASSWORD=${MOSQUITTO_PASSWORD_backend:-$(grep '^MOSQUITTO_PASSWORD_backend=' "$CREDS_OUT" | cut -d= -f2)}"
  echo "MQTT_CA_FILE=$CERTS_DIR/ca.crt"
} >> "$CREDS_OUT"
chown root:root "$CREDS_OUT"

echo "==> 3/5 ACL..."
cp "$ROOT/config/mosquitto/acl" /etc/mosquitto/acl

echo "==> 4/5 Configuration du listener 8883 (TLS)..."
cp "$ROOT/config/mosquitto.conf" /etc/mosquitto/conf.d/prototype.conf

chown mosquitto:mosquitto "$PASSWD_FILE" /etc/mosquitto/acl
chmod 640 "$PASSWD_FILE" /etc/mosquitto/acl

echo "==> 5/5 Redémarrage de Mosquitto..."
systemctl restart mosquitto
systemctl is-active --quiet mosquitto && echo "Mosquitto actif (8883 TLS, 1883 fermé)" \
  || { echo "ECHEC : mosquitto inactif — voir journalctl -u mosquitto"; exit 1; }

echo ""
echo "Identifiants écrits dans : $CREDS_OUT"
echo "Test rapide :"
echo "  mosquitto_sub -h localhost -p 8883 --cafile $CERTS_DIR/ca.crt -u backend -P <mdp-backend> -t 'transport/+/position' -C 1"
