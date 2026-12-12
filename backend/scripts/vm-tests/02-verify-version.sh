#!/usr/bin/env bash
# =============================================================================
# 02-verify-version.sh — Vérifie que le dépôt est sur le commit attendu
#   d02388ee6471e3296a1f2605a441229e2fb6985d  (feat(backend): inbox SQLite)
#
# LECTURE SEULE : aucun git pull / reset / checkout / clean / commit / push.
# Codes de sortie : 0 = HEAD conforme ; 1 = écart (hash, branche, diff --check).
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"

EXPECTED_COMMIT="d02388ee6471e3296a1f2605a441229e2fb6985d"
RC=0

echo "=== 02-verify-version — $(date -u '+%Y-%m-%dT%H:%M:%SZ') ==="
echo "repo: $REPO_ROOT"

if ! git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "[FAIL] $REPO_ROOT n'est pas un dépôt git"
  exit 1
fi

BRANCH="$(git -C "$REPO_ROOT" branch --show-current 2>/dev/null)"
HEAD="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null)"
echo "branche courante : ${BRANCH:-(détachée)}"
echo "HEAD             : $HEAD"
echo "attendu          : $EXPECTED_COMMIT"

if [[ "$HEAD" == "$EXPECTED_COMMIT" ]]; then
  echo "[OK] HEAD conforme au commit attendu"
else
  echo "[FAIL] HEAD ($HEAD) != commit attendu ($EXPECTED_COMMIT)"
  RC=1
fi

# État du working tree (compteurs uniquement, jamais de contenu de diff)
NB_MODIFIED="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null | wc -l)"
echo "entrées git status (modifiés/non suivis, sans détail) : $NB_MODIFIED"

# git diff --check : 0 = pas d'erreur d'espaces ; les warnings LF/CRLF sont OK
if git -C "$REPO_ROOT" diff --check >/dev/null 2>&1; then
  echo "[OK] git diff --check : aucune erreur (exit 0)"
else
  echo "[FAIL] git diff --check : exit non nul"
  RC=1
fi

echo "commit HEAD : $(git -C "$REPO_ROOT" log -1 --oneline 2>/dev/null)"
echo "=== Bilan 02-verify-version : RC=$RC ==="
exit "$RC"
