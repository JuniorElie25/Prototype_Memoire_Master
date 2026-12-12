#!/usr/bin/env bash
# =============================================================================
# run-preflight.sh — Orchestre les contrôles 01 → 04 dans l'ordre et produit
# un rapport horodaté dans backend/scripts/vm-tests/reports/.
#
# - N'arrête PAS au premier échec : exécute tous les contrôles possibles.
# - Aucun secret dans le rapport : filtre de rédaction appliqué
#   (PASSWORD=... / SECRET=... / TOKEN=... masqués), et les scripts eux-mêmes
#   n'affichent jamais le contenu du .env.
# - Aucun service démarré, aucune base modifiée, aucune installation.
# - Idempotent : sûr à relancer (nouveau rapport horodaté à chaque exécution).
#
# Code de sortie : 0 si 01/02/03 passent tous ; 1 sinon (04 est informatif).
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPORTS_DIR="$SCRIPT_DIR/reports"
mkdir -p "$REPORTS_DIR"
REPORT="$REPORTS_DIR/preflight-$(date -u '+%Y%m%d-%H%M%SZ').txt"

# Filtre de rédaction des secrets (défense en profondeur)
redact() { sed -E 's/((PASSWORD|PASSWD|SECRET|TOKEN|API_KEY)[[:space:]]*[:=][[:space:]]*)[^[:space:]]+/\1***REDACTED***/gI'; }

{
  echo "======================================================================"
  echo " RAPPORT PREFLIGHT — Prototype_Memoire_Master (commit d02388ee…)"
  echo " Généré le : $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo " Hôte      : $(uname -a)"
  echo " Repo      : $(cd "$SCRIPT_DIR/../../.." && pwd)"
  echo "======================================================================"
} | tee "$REPORT"

declare -a NAMES=("01-preflight" "02-verify-version" "03-backend-tests" "04-inbox-check")
declare -a CODES=()
OVERALL=0

for n in "${NAMES[@]}"; do
  echo "" | tee -a "$REPORT"
  echo "########## $n.sh ##########" | tee -a "$REPORT"
  bash "$SCRIPT_DIR/$n.sh" 2>&1 | redact | tee -a "$REPORT"
  CODES+=("${PIPESTATUS[0]}")
done

echo "" | tee -a "$REPORT"
echo "======================================================================" | tee -a "$REPORT"
echo " BILAN FINAL — $(date -u '+%Y-%m-%dT%H:%M:%SZ')" | tee -a "$REPORT"
for i in "${!NAMES[@]}"; do
  line="  ${NAMES[$i]}.sh -> code de sortie ${CODES[$i]}"
  if [[ "${CODES[$i]}" -eq 0 ]]; then line="$line [OK]"; else line="$line [ECHEC]"; fi
  echo "$line" | tee -a "$REPORT"
done
# 04 est informatif : non bloquant. 01/02/03 doivent passer.
for i in 0 1 2; do
  [[ "${CODES[$i]}" -ne 0 ]] && OVERALL=1
done
echo " Rapport : $REPORT" | tee -a "$REPORT"
if [[ "$OVERALL" -eq 0 ]]; then
  echo " RÉSULTAT GLOBAL : PRÉREQUIS OK (01-03 passent ; 04 informatif)" | tee -a "$REPORT"
else
  echo " RÉSULTAT GLOBAL : ÉCHEC — corriger les points [FAIL]/[ECHEC] ci-dessus" | tee -a "$REPORT"
fi
echo "======================================================================" | tee -a "$REPORT"
exit "$OVERALL"
