#!/usr/bin/env bash
# =============================================================================
# 01-preflight.sh — Contrôle d'environnement AVANT déploiement/validation
# Cible : VM Ubuntu 26.04 LTS, commit attendu d02388ee6471e3296a1f2605a441229e2fb6985d
#
# Règles de sécurité :
#   - AUCUN secret du .env n'est affiché (seules les clés PORT et INBOX_PATH
#     sont extraites, jamais les mots de passe / secrets / jetons) ;
#   - AUCUNE installation automatique, AUCUNE modification système ;
#   - AUCUNE base de données n'est touchée (lecture seule) ;
#   - script idempotent et sûr à relancer.
#
# Codes de sortie : 0 = tous les prérequis ESSENTIELS présents ;
#                    1 = au moins un prérequis essentiel manque.
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="$(cd "$BACKEND_DIR/.." && pwd)"

FAILURES=0
ok()   { printf '[OK]   %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*"; }
fail() { printf '[FAIL] %s\n' "$*"; FAILURES=$((FAILURES + 1)); }
info() { printf '[INFO] %s\n' "$*"; }

echo "=== 01-preflight — $(date -u '+%Y-%m-%dT%H:%M:%SZ') ==="
echo "BACKEND_DIR=$BACKEND_DIR"

# --- 1. Système ---------------------------------------------------------------
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  info "OS: ${PRETTY_NAME:-inconnu} (${ID:-?})"
  if [[ "${ID:-}" == "ubuntu" ]]; then
    ok "Distribution Ubuntu détectée (${PRETTY_NAME:-?})"
    case "${PRETTY_NAME:-}" in *26.04*) ok "Version cible 26.04 LTS atteinte";; *) warn "Cible visée : Ubuntu 26.04 LTS (trouvé : ${PRETTY_NAME:-?})";; esac
  else
    warn "Distribution non Ubuntu (${PRETTY_NAME:-?}) — ce script cible Ubuntu 26.04 LTS"
  fi
else
  warn "/etc/os-release illisible — distribution inconnue"
fi
info "Architecture: $(uname -m)"

# --- 2. Node.js + node:sqlite (ESSENTIEL : l'inbox SQLite en dépend) ----------
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  info "Node.js $(node -v), npm $(npm -v 2>/dev/null || echo '?')"
  if [[ "$NODE_MAJOR" -ge 24 ]]; then
    ok "Node.js >= 24 requis (${NODE_MAJOR})"
  else
    fail "Node.js >= 24 requis pour node:sqlite (trouvé: $(node -v)) [ESSENTIEL]"
  fi
  if node -e "require('node:sqlite')" >/dev/null 2>&1; then
    ok "node:sqlite disponible (inbox SQLite)"
  else
    fail "node:sqlite indisponible [ESSENTIEL]"
  fi
else
  fail "node introuvable [ESSENTIEL]"
fi

# --- 3. MongoDB 7 (binaire ESSENTIEL, service actif ESSENTIEL) -----------------
if command -v mongod >/dev/null 2>&1; then
  ok "mongod: $(mongod --version 2>/dev/null | head -1)"
else
  fail "mongod introuvable (MongoDB 7 requis) [ESSENTIEL]"
fi
if command -v systemctl >/dev/null 2>&1; then
  if [[ "$(systemctl is-active mongod 2>/dev/null)" == "active" ]]; then
    ok "service mongod: active"
  else
    fail "service mongod: $(systemctl is-active mongod 2>/dev/null || echo 'inactif') [ESSENTIEL]"
  fi
else
  fail "systemctl absent (systemd requis sur la VM) [ESSENTIEL]"
fi
command -v mongosh >/dev/null 2>&1 && info "mongosh présent" || warn "mongosh absent (facultatif)"

# --- 4. Redis 7 ----------------------------------------------------------------
if command -v redis-server >/dev/null 2>&1; then
  ok "redis-server: $(redis-server --version 2>/dev/null | head -1)"
else
  fail "redis-server introuvable (Redis 7 requis) [ESSENTIEL]"
fi
if command -v systemctl >/dev/null 2>&1; then
  if [[ "$(systemctl is-active redis-server 2>/dev/null)" == "active" ]]; then
    ok "service redis-server: active"
    if [[ "$(redis-cli ping 2>/dev/null)" == "PONG" ]]; then
      ok "redis-cli ping: PONG"
    else
      fail "redis-cli ping: pas de PONG [ESSENTIEL]"
    fi
  else
    fail "service redis-server: inactif [ESSENTIEL]"
  fi
fi

# --- 5. Mosquitto 2 (broker TLS 8883) -------------------------------------------
if command -v mosquitto >/dev/null 2>&1; then
  ok "mosquitto: $(mosquitto --help 2>&1 | head -1)"
else
  fail "mosquitto introuvable (broker 2.x requis) [ESSENTIEL]"
fi
if command -v systemctl >/dev/null 2>&1; then
  if [[ "$(systemctl is-active mosquitto 2>/dev/null)" == "active" ]]; then
    ok "service mosquitto: active"
    if command -v ss >/dev/null 2>&1; then
      if ss -ltnH 'sport = :8883' 2>/dev/null | grep -q .; then
        ok "port 8883 (TLS) à l'écoute"
      else
        warn "port 8883 non vu à l'écoute (facultatif si service actif)"
      fi
    fi
  else
    fail "service mosquitto: inactif [ESSENTIEL]"
  fi
fi

# --- 6. Espace disque (ESSENTIEL : >= 2 GiB libres sur le FS du backend) -----
FREE_MIB="$(df -Pm "$BACKEND_DIR" 2>/dev/null | awk 'NR==2 {print $4}')"
if [[ -n "${FREE_MIB:-}" && "$FREE_MIB" -ge 2048 ]]; then
  ok "espace disque libre: ${FREE_MIB} MiB (>= 2048 requis)"
else
  fail "espace disque libre insuffisant: ${FREE_MIB:-inconnu} MiB [ESSENTIEL]"
fi

# --- 7. Répertoire de données backend/data/ (facultatif : créé au boot) --------
DATA_DIR="$BACKEND_DIR/data"
if [[ -d "$DATA_DIR" ]]; then
  if [[ -w "$DATA_DIR" ]]; then
    ok "backend/data existe et est accessible en écriture"
  else
    fail "backend/data existe mais NON accessible en écriture [ESSENTIEL s'il existe]"
  fi
  if [[ -f "$DATA_DIR/inbox.sqlite" ]]; then
    info "inbox présente: $DATA_DIR/inbox.sqlite ($(stat -c '%s octets' "$DATA_DIR/inbox.sqlite" 2>/dev/null || echo '?')) — voir 04-inbox-check.sh"
  else
    info "inbox absente de backend/data (sera créée au premier démarrage du backend)"
  fi
else
  warn "backend/data n'existe pas encore (facultatif — créé automatiquement au boot, hors git)"
fi

# --- 8. Fichier .env : existence UNIQUEMENT (jamais de contenu affiché) -------
ENV_FILE="$BACKEND_DIR/.env"
if [[ -f "$ENV_FILE" ]]; then
  ok ".env présent dans backend/ (contenu JAMAIS affiché par ce script)"
  # Extraction ciblée de clés non sensibles uniquement (jamais de secrets)
  PORT="$(grep -E '^PORT=' "$ENV_FILE" | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
  INBOX_PATH_ENV="$(grep -E '^INBOX_PATH=' "$ENV_FILE" | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
  [[ -n "$INBOX_PATH_ENV" ]] && info "INBOX_PATH configuré dans .env"
else
  fail ".env absent de backend/ (copier depuis .env.example et renseigner) [ESSENTIEL]"
  PORT=""
fi

# --- 9. Port backend : doit être LIBRE, sans démarrer de service --------------
PORT="${PORT:-3001}"
info "port backend attendu: $PORT"
if command -v ss >/dev/null 2>&1; then
  if ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q .; then
    fail "port $PORT déjà à l'écoute (quelque chose tourne déjà ?) [ESSENTIEL]"
  else
    ok "port $PORT libre"
  fi
else
  warn "ss indisponible — vérification du port $PORT ignorée"
fi

echo "=== Bilan 01-preflight : $FAILURES prérequis essentiel(s) manquant(s) ==="
if [[ "$FAILURES" -gt 0 ]]; then
  exit 1
fi
exit 0
