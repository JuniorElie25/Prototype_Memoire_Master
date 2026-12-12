#!/usr/bin/env bash
# =============================================================================
# 04-inbox-check.sh — Contrôle NON DESTRUCTIF de l'inbox SQLite configurée
#
# - N'ouvre la base qu'en LECTURE (readOnly: true ; repli en ouverture
#   normale UNIQUEMENT si readOnly échoue, et dans ce cas AUCUNE écriture
#   n'est exécutée : uniquement des PRAGMA en lecture et des SELECT).
# - Ne crée JAMAIS la base si elle est absente (message explicite alors).
# - Ne modifie / supprime / rejoue AUCUNE ligne (pas de INSERT/UPDATE/DELETE).
#
# Chemin résolu : $INBOX_PATH (env) > INBOX_PATH du .env (clé non secrète
# extraite seule) > backend/data/inbox.sqlite (défaut).
#
# Code de sortie : 0 = contrôle effectué (ou base absente, cas informatif) ;
#                  3 = base présente mais illisible.
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

echo "=== 04-inbox-check — $(date -u '+%Y-%m-%dT%H:%M:%SZ') ==="

# Résolution du chemin SANS afficher le .env (une seule clé extraite)
DB="${INBOX_PATH:-}"
if [[ -z "$DB" && -f "$BACKEND_DIR/.env" ]]; then
  DB="$(grep -E '^INBOX_PATH=' "$BACKEND_DIR/.env" | tail -1 | cut -d= -f2 | tr -d '[:space:]')"
fi
if [[ -z "$DB" ]]; then
  DB="$BACKEND_DIR/data/inbox.sqlite"
elif [[ "$DB" != /* ]]; then
  DB="$BACKEND_DIR/$DB"   # chemin relatif -> relatif à backend/
fi
echo "inbox vérifiée : $DB"

if [[ ! -f "$DB" ]]; then
  echo "[INFO] Base ABSENTE : l'inbox n'est pas encore initialisée."
  echo "       Aucune création effectuée ici (elle sera créée au premier démarrage du backend)."
  echo "=== Bilan 04-inbox-check : base absente (informatif), RC=0 ==="
  exit 0
fi
if [[ ! -r "$DB" ]]; then
  echo "[FAIL] Base présente mais illisible (droits) : $DB"
  exit 3
fi
echo "taille : $(stat -c '%s octets' "$DB" 2>/dev/null || echo '?') ; fichiers associés :"
ls -la "$DB"* 2>/dev/null | awk '{print "  " $NF, $5 "o"}'

node - "$DB" <<'NODE_EOF'
const { DatabaseSync } = require('node:sqlite');
const dbPath = process.argv[2];
try {
  let db;
  let mode = 'readOnly';
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (e) {
    // WAL non récupérable en readOnly, etc. : repli en ouverture normale,
    // mais AUCUNE écriture ne sera faite (uniquement PRAGMA/SELECT ci-dessous).
    mode = 'read-write (aucune écriture effectuée)';
    db = new DatabaseSync(dbPath);
  }
  console.log(`mode d'ouverture : ${mode}`);
  // busy_timeout est un réglage de CONNEXION : on le positionne puis on relit
  db.exec('PRAGMA busy_timeout=5000');
  const one = (sql) => Object.values(db.prepare(sql).get() ?? {})[0];
  console.log(`journal_mode=${one('PRAGMA journal_mode')} (attendu: wal)`);
  console.log(`synchronous=${one('PRAGMA synchronous')} (2 = FULL attendu)`);
  console.log(`busy_timeout=${one('PRAGMA busy_timeout')} (attendu: 5000, posé localement)`);
  const ic = db.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]);
  console.log(`integrity_check=${ic.join(' | ')}`);
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='inbox'")
    .all().length > 0;
  if (!hasTable) {
    console.log('table inbox : ABSENTE (base présente mais jamais initialisée par le backend)');
  } else {
    console.log('lignes par statut :');
    const rows = db.prepare('SELECT status, COUNT(*) AS n FROM inbox GROUP BY status ORDER BY status').all();
    for (const r of rows) console.log(`  ${r.status} = ${r.n}`);
    for (const s of ['pending', 'processing', 'done', 'conflict']) {
      const n = db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE status = ?').get(s).n;
      console.log(`  statut '${s}' : ${n}`);
    }
    console.log('AUCUNE ligne modifiée/supprimée/rejouée par ce contrôle.');
  }
  db.close();
} catch (e) {
  console.error(`[FAIL] lecture de l'inbox impossible : ${e.code || ''} errcode=${e.errcode ?? '?'} ${e.message}`);
  process.exit(3);
}
NODE_EOF
RC=$?
echo "=== Bilan 04-inbox-check : RC=$RC ==="
exit "$RC"
