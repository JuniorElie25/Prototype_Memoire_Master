#!/usr/bin/env bash
# =============================================================================
# 03-backend-tests.sh — Exécute la suite de tests unitaires du backend (npm test)
#
# - Ne démarre PAS le backend.
# - Ne touche à AUCUNE base réelle : les tests utilisent des mocks en mémoire
#   (MongoDB/Redis/Socket.IO simulés) et une inbox SQLite en :memory:.
# - N'installe rien automatiquement : si node_modules est absent, le script
#   s'arrête avec un message (npm ci manuel requis, hors de ce script).
#
# Code de sortie : celui de npm test (0 = tous les tests passent).
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

echo "=== 03-backend-tests — $(date -u '+%Y-%m-%dT%H:%M:%SZ') ==="
echo "backend: $BACKEND_DIR"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[FAIL] node/npm introuvables"
  exit 2
fi

if [[ ! -d "$BACKEND_DIR/node_modules" ]]; then
  echo "[FAIL] backend/node_modules absent — exécutez manuellement : cd backend && npm ci"
  echo "       (aucune installation automatique effectuée par ce script)"
  exit 2
fi

cd "$BACKEND_DIR" || exit 2
OUT="$(mktemp)"
trap 'rm -f "$OUT"' EXIT
npm test 2>&1 | tee "$OUT"
RC="${PIPESTATUS[0]}"
echo "---"
echo "résumé npm test :"
grep -E '^ℹ (tests|pass|fail)' "$OUT" || true
echo "code de sortie npm test : $RC"
echo "=== Bilan 03-backend-tests : RC=$RC ==="
exit "$RC"
