# vm-tests — Préflight et validation VM (Ubuntu 26.04 LTS)

Scripts de **préparation et validation** du déploiement du backend sur la VM
Ubuntu 26.04 LTS, pour le commit visé :

```
d02388ee6471e3296a1f2605a441229e2fb6985d   feat(backend): add durable SQLite inbox and startup replay
```

## Contenu

| Fichier | Rôle |
|---|---|
| `01-preflight.sh` | Environnement : OS/arch, Node ≥ 24 + `node:sqlite`, MongoDB 7, Redis 7, Mosquitto 2 (binaires **et** services actifs), espace disque, droits sur `backend/data/`, existence de `.env` (jamais affiché), port backend libre. distingue prérequis **essentiels** (échec → exit 1) et **facultatifs** (warning). |
| `02-verify-version.sh` | Vérifie (lecture seule) que le dépôt est sur `d02388ee…` : branche, HEAD, `git status` (compteur seulement), `git diff --check`. **Aucun** pull/reset/checkout. |
| `03-backend-tests.sh` | `npm test` dans `backend/` (tests unitaires à mocks — aucune base réelle touchée). N'installe rien automatiquement. |
| `04-inbox-check.sh` | Contrôle **non destructif** de l'inbox SQLite : ouverture en `readOnly`, `journal_mode`/`synchronous`/`busy_timeout`, `integrity_check`, comptes par statut (`pending`/`processing`/`done`/`conflict`). Ne crée jamais la base si absente, n'écrit jamais. |
| `run-preflight.sh` | Orchestre 01→04 dans l'ordre, **continue malgré les échecs**, écrit un rapport horodaté dans `reports/` avec filtre de rédaction des secrets. |

## Prérequis (sur la VM, AVANT ces scripts)

1. Ubuntu 26.04 LTS, `sudo bash scripts/install.sh` (Node 24 LTS, MongoDB 7, Redis 7, Mosquitto 2.0 + TLS 8883) ;
2. dépôt cloné et positionné sur le commit visé (voir `02-verify-version.sh`) ;
3. `cd backend && npm ci` (les scripts ne font **pas** d'installation automatique) ;
4. `cp backend/.env.example backend/.env` renseigné (mots de passe Mosquitto depuis
   `config/mosquitto/credentials.generated.env`, `JWT_SECRET`, etc.) — **le `.env` ne doit jamais être commité ni affiché**.

## Commandes d'exécution (depuis la racine du dépôt)

```bash
bash backend/scripts/vm-tests/run-preflight.sh          # les 4 contrôles + rapport
# ou individuellement :
bash backend/scripts/vm-tests/01-preflight.sh
bash backend/scripts/vm-tests/02-verify-version.sh
bash backend/scripts/vm-tests/03-backend-tests.sh
bash backend/scripts/vm-tests/04-inbox-check.sh
```

Les scripts sont **idempotents** et sûrs à relancer ; chaque exécution de
`run-preflight.sh` produit un nouveau rapport horodaté dans
`backend/scripts/vm-tests/reports/`.

## Résultats attendus

- `01-preflight.sh` : tous les points `[OK]`, aucun `[FAIL]` → exit 0 (sur la VM préparée) ;
- `02-verify-version.sh` : `HEAD == d02388ee…`, `git diff --check` exit 0 → exit 0 ;
- `03-backend-tests.sh` : **99 tests, 99 pass, 0 fail** → exit 0 ;
- `04-inbox-check.sh` : si `backend/data/inbox.sqlite` existe → `journal_mode=wal`,
  `synchronous=2`, `integrity_check=ok`, comptes par statut ; si absente →
  message « non initialisée », exit 0 (informatif, la base sera créée au boot).

## Limites — ce que ces scripts ne font PAS

- Aucun démarrage du backend, aucun broker/base réel contacté par les tests unitaires ;
- **Aucun test de résilience automatisé ici** : arrêt brutal de MongoDB, kill -9 du
  backend, suppression/corruption de fichiers SQLite, coupures réseau (tc netem),
  purge de données… Ces scénarios seront traités dans une **intervention dédiée**,
  sur un environnement isolé avec des **données synthétiques** (jamais sur des données
  réelles) — cf. `tests/README.md` (scénarios S1–S6).

## Sécurité

- Le contenu de `.env` n'est **jamais** affiché (seules les clés non sensibles
  `PORT` et `INBOX_PATH` sont extraites) ; le rapport applique un filtre de
  rédaction `PASSWORD/SECRET/TOKEN/API_KEY=***` en défense en profondeur ;
- `04-inbox-check.sh` ouvre la base en lecture seule et n'exécute que des
  `PRAGMA`/`SELECT` — aucune ligne n'est modifiée, supprimée ou rejouée ;
- Aucun script ne supprime/réinitialise MongoDB, Redis ou SQLite ;
- Aucun logiciel n'est installé et aucune configuration système n'est modifiée
  par ces scripts.

## Tests automatisés vs tests de résilience réels

| Niveau | Où | Données | Exemples |
|---|---|---|---|
| Tests unitaires/intégration (`npm test`, 99 tests) | `backend/tests/` | mocks en mémoire, inbox `:memory:` | logique subscriber, compteurs, amorçage, inbox, boot |
| Preflight (ces scripts) | VM 26.04 | aucune (lecture seule) | environnement, version, services, inbox |
| **Résilience réelle (S1–S6)** | VM dédiée, données synthétiques | MongoDB/Redis/Mosquitto réels | latence, réseau dégradé, coupure 30 min + rejeu inbox au boot, charge, dispo 48 h — **intervention séparée** |
