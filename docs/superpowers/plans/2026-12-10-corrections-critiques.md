# Corrections critiques du prototype — Plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Corriger la perte de données S3 (écriture MongoDB systématique des messages hors ordre) et sécuriser le prototype (MQTT TLS+ACL+password, JWT Socket.IO/REST, seuil 24 h sur les horodatages) conformément au PRD du 2026-12-10.

**Architecture:** Le handler MQTT est extrait en fonction testable (`createMessageHandler`) : validation → insert MongoDB (index unique = dédoublonnage) → Redis/Socket.IO uniquement si timestamp plus récent. L'authentification repose sur des JWT HS256 (`jsonwebtoken`, secret `JWT_SECRET`) vérifiés par signature, avec rôles `driver`/`operator`/`viewer` ; les jetons sont mintés par CLI. Mosquitto passe en TLS 8883 seul avec `password_file` + `acl_file`.

**Tech Stack:** Node.js ESM (24 LTS cible), Express, Socket.IO, mqtt.js, MongoDB driver, ioredis, jsonwebtoken (^9), Mosquitto 2.0, `node --test` pour les tests (mocks, sans dépendances externes).

**Spec:** `docs/superpowers/specs/2026-12-10-corrections-critiques-design.md` (design approuvé) — PRD du 2026-12-10.

## Global Constraints

- JS ESM, pas de TypeScript ; logs/commentaires en français, style existant (`log()` horodaté).
- Vérification locale : `node --check` sur chaque fichier modifié + `npm test` (backend) + `npm run build` (dashboard) + `npm audit --omit=dev`.
- Pas de Mongo/Redis/Mosquitto sur cette machine Windows : les tests unitaires mockent ces dépendances ; le test réseau S3 (`tc netem`) reste à faire sur la VM Linux (documenté dans RAPPORT_CORRECTIONS.md).
- Réponses et documentation en français.
- Ne pas toucher au répertoire imbriqué `Prototype Master/Prototype Master/`.

## Review Focus

1. **Message en retard (rejeu S3)** : écrit dans MongoDB, `reordered++`, PAS de mise à jour Redis ni d'émission Socket.IO — testé par `tests/subscriber.test.js`.
2. **Doublon exact (vehicleId+timestamp)** : rejeté par l'index unique (erreur 11000) → `duplicates++`, aucune double écriture — testé.
3. **Usurpation d'identité terminal** : un jeton `driver` V2 ne peut pas s'enregistrer/émettre pour V1 — testé via le contrôle `socket.auth.vehicleId === payload.vehicleId`.
4. **Horodatage > 24 h dans le passé** : rejeté par `validatePosition` (anti-injection d'historique faux) — testé par `tests/validate.test.js`.
5. **Écriture REST sans jeton operator** : 401/403 — testé par `tools/test-spoofing.js --mode after`.

---

### Task 1: Seuil « 24 h dans le passé » dans la validation

**Files:**
- Modify: `backend/utils/validate.js`
- Create: `backend/tests/validate.test.js`

**Interfaces:**
- Consumes: rien.
- Produces: `validatePosition(msg)` inchangé en signature ; nouvelles constantes exportées `MAX_FUTURE_SKEW_MS = 60_000`, `MAX_PAST_SKEW_MS = 24 * 3600 * 1000`.

- [ ] **Step 1: Écrire le test qui échoue** — `backend/tests/validate.test.js` (node:test) : `validatePosition` avec `timestamp = new Date(Date.now() - 25*3600*1000).toISOString()` → `ok === false` et errors contient 'trop ancien' ; avec `Date.now() - 3600*1000` → `ok === true` ; avec futur > 60 s → `ok === false`.
- [ ] **Step 2: Lancer le test, vérifier l'échec** — `cd backend && npm test -- validate` → FAIL (pas de rejet à 25 h).
- [ ] **Step 3: Implémenter** dans `validate.js` : exporter les deux constantes ; ajouter après le contrôle futur : `if (Date.now() - ts.getTime() > MAX_PAST_SKEW_MS) errors.push('timestamp trop ancien (> 24 h dans le passé)')`.
- [ ] **Step 4: Relancer le test** — `npm test -- validate` → PASS.
- [ ] **Step 5: Vérifier la syntaxe** — `node --check utils/validate.js`.

### Task 2: Subscriber — écriture MongoDB systématique (fix S3)

**Files:**
- Modify: `backend/mqtt/subscriber.js`
- Modify: `backend/db/mongo.js`
- Create: `backend/tests/subscriber.test.js`

**Interfaces:**
- Produces: `createMessageHandler({ positions, redis, io, stats, log, lastTsByVehicle, vehiclesById })` → `async (topic, payload) => void` ; `startMqttSubscriber({ io, db, redis, brokerState, log })` branche le handler sur `client.on('message')` et retourne `{ client, stats, emitStatus }` (signature inchangée pour `server.js`).
- `stats` : `{ received, accepted, rejected, duplicates, reordered, errors, lastActivity }`.

- [ ] **Step 1: Écrire les tests qui échouent** — `backend/tests/subscriber.test.js` avec mocks (`positions.insertOne` simule l'index unique : lève `{ code: 11000 }` si `vehicleId|timestamp` déjà vu ; `redis` = Map avec `get/set` ; `io.emit` enregistré) :
  - message récent → `insertOne` appelé, `redis.set` appelé, `io.emit('position:update')` émis, `stats.accepted === 1` ;
  - puis message même véhicule, timestamp antérieur → `insertOne` **appelé**, `redis.set` **non** appelé, aucun nouvel emit, `stats.reordered === 1` ;
  - rejouer le 2e message (même vehicleId+timestamp) → `stats.duplicates === 1`, pas de 3e insertion ;
  - message invalide (`latitude: 999`) → `stats.rejected === 1`, aucune insertion ;
  - message à > 24 h dans le passé → `stats.rejected === 1`.
- [ ] **Step 2: Lancer, vérifier l'échec** — `cd backend && npm test -- subscriber` → FAIL (l'ancien code rejette le message ancien avant Mongo).
- [ ] **Step 3: Implémenter** `createMessageHandler` dans `subscriber.js` : parse JSON (échec → `rejected++`) → `validatePosition` (échec → `rejected++` + log) → `insertOne(toGeoJson(value))` (erreur `code === 11000` → `duplicates++`, sinon `errors++`) → `lastTs = lastTsByVehicle.get(vehicleId)` (si absent, amorcer depuis `redis.get('vehicle:last:'+vehicleId)`) → si `ts > lastTs` : `lastTsByVehicle.set`, `accepted++`, `redis.set(... EX 43200)`, `io.emit('position:update', enriched)` ; sinon `reordered++` + log « arrivé en retard mais enregistré ». Supprimer l'ancien rejet hors-ordre et l'ancien dédoublonnage Redis `lastTs === ts`.
- [ ] **Step 4: `startMqttSubscriber`** instancie `stats`, `lastTsByVehicle = new Map()`, appelle `createMessageHandler(...)`, branche sur `client.on('message', handler)` ; conserve abonnement QoS 1, `emitStatus`, brokerState.
- [ ] **Step 5: `mongo.js`** — créer d'abord l'index **unique** `{ vehicleId: 1, timestamp: -1 }` (échec → `console.warn` explicite « index unique indisponible, dédoublonnage désactivé » + index non unique de secours), puis `2dsphere`.
- [ ] **Step 6: Relancer les tests** — `npm test` → PASS. `node --check mqtt/subscriber.js db/mongo.js`.

### Task 3: Cœur d'authentification JWT + CLI + env

**Files:**
- Create: `backend/auth/jwt.js`
- Create: `backend/api/middleware/auth.js`
- Create: `backend/tools/mint-token.js`
- Create: `backend/.env.example`
- Modify: `backend/package.json` (dépendance `jsonwebtoken`, script `"test": "node --test tests/"`)

**Interfaces:**
- `auth/jwt.js` produit : `ROLES = { DRIVER: 'driver', OPERATOR: 'operator', VIEWER: 'viewer' }`, `signToken(payload, { expiresIn } = {})`, `verifyToken(token)` → `{ ok: true, payload } | { ok: false, error }`, `getJwtSecret()` (lit `JWT_SECRET` ; si absent et `NODE_ENV !== 'production'`, fallback `dev-secret-change-me` + warning console ; sinon lève).
- `api/middleware/auth.js` produit : `requireAuth(req,res,next)` (header `Authorization: Bearer <token>` ; 401 sinon ; pose `req.auth = payload`), `requireRole(role)` (403 si `req.auth.role !== role`).
- `tools/mint-token.js` : `node tools/mint-token.js --role driver --vehicle V1 [--expires 720h]` → imprime le JWT + un rappel d'usage.

- [ ] **Step 1: Ajouter la dépendance** — `cd backend && npm install jsonwebtoken@^9` ; ajouter `"test": "node --test tests/"` dans `package.json`.
- [ ] **Step 2: Implémenter `auth/jwt.js` et `middleware/auth.js`** (signatures ci-dessus, HS256 via `jsonwebtoken`).
- [ ] **Step 3: Implémenter `tools/mint-token.js`** (parse args, `signToken({ role, vehicleId?, iat } , { expiresIn })`, impression + exemple curl/Socket.IO).
- [ ] **Step 4: Créer `backend/.env.example`** : `PORT=3001`, `MONGODB_URI`, `MONGODB_DB`, `REDIS_URL`, `MQTT_URL=mqtts://localhost:8883`, `MQTT_USERNAME=backend`, `MQTT_PASSWORD=`, `MQTT_CA_FILE=/etc/mosquitto/certs/ca.crt`, `JWT_SECRET=`, `SOCKET_CORS_ORIGIN=*` — avec commentaires FR.
- [ ] **Step 5: Test rapide du mint/vérif** — `node tools/mint-token.js --role operator` puis une ligne `node -e` qui vérifie le jeton ; `node --check` sur les 3 fichiers.

### Task 4: Socket.IO — middleware JWT + anti-usurpation terminal

**Files:**
- Modify: `backend/socket/events.js`

**Interfaces:**
- Consume: `verifyToken`, `ROLES` de Task 3.
- Le middleware `io.use` lit `socket.handshake.auth.token` ; connexion refusée (`next(new Error(...))`) si absent/invalide ; pose `socket.auth`.
- `terminal:register` et `terminal:position` exigent `socket.auth.role === 'driver'` **et** `socket.auth.vehicleId === payload.vehicleId`, sinon `terminal:error` / `terminal:ack { ok:false }`.

- [ ] **Step 1: Implémenter** le middleware + les deux contrôles dans `events.js` (conserver le reste : salles, store-and-forward des messages, relais MQTT).
- [ ] **Step 2: Vérifier** — `node --check socket/events.js`.

### Task 5: REST — protéger la route d'écriture

**Files:**
- Modify: `backend/api/routes.js`

- [ ] **Step 1: Implémenter** — `router.post('/api/vehicles/:id/message', requireAuth, requireRole(ROLES.OPERATOR), ...)` ; GET inchangés (publics).
- [ ] **Step 2: Vérifier** — `node --check api/routes.js`.

### Task 6: Clients MQTT — identifiants + TLS

**Files:**
- Create: `backend/mqtt/client-options.js`
- Modify: `backend/mqtt/subscriber.js`, `backend/mqtt/publisher.js`, `backend/tools/simulate.js`, `backend/tools/latency-check.js`

**Interfaces:**
- `mqttClientOptions(extra = {})` : fusionne `{ keepalive: 60, reconnectPeriod: 10000, protocolVersion: 4, ...extra }` + `username`/`password` depuis `MQTT_USERNAME`/`MQTT_PASSWORD` si définis + `ca = readFileSync(MQTT_CA_FILE)` et `rejectUnauthorized: true` si `MQTT_CA_FILE` défini (nécessaire pour `mqtts://`).
- `simulate.js` : nouveaux args `--username`, `--password`, `--ca <fichier>` (fallback env) ; `latency-check.js` : mêmes env via `mqttClientOptions` + socket avec `auth: { token: process.env.PROBE_TOKEN }` (rôle viewer).

- [ ] **Step 1: Créer `client-options.js`** ; l'utiliser dans `subscriber.js` et `publisher.js`.
- [ ] **Step 2: Mettre à jour `simulate.js` et `latency-check.js`**.
- [ ] **Step 3: Vérifier** — `node --check` sur les 4 fichiers.

### Task 7: Broker Mosquitto — config durcie, ACL, scripts

**Files:**
- Modify: `config/mosquitto.conf`
- Create: `config/mosquitto/acl`
- Create: `scripts/gen-certs.sh`
- Create: `scripts/setup-mosquitto.sh`
- Modify: `scripts/install.sh`, `scripts/install-ubuntu-25.04.sh`
- Modify: `.gitignore`

- [ ] **Step 1: `config/mosquitto.conf`** — `listener 8883 0.0.0.0` avec `cafile/certfile/keyfile` (`/etc/mosquitto/certs/...`), `require_certificate false`, `allow_anonymous false`, `password_file /etc/mosquitto/passwd`, `acl_file /etc/mosquitto/acl`, persistance conservée ; 1883 commenté (fermé).
- [ ] **Step 2: `config/mosquitto/acl`** — généré depuis `config/vehicles.json` : pour chaque `Vx` : `user vehicle_Vx` + `topic write transport/Vx/position` ; `user backend` : `topic read transport/+/position` + `topic write command/+/announcement` (le publisher relaie les annonces).
- [ ] **Step 3: `scripts/gen-certs.sh`** — CA + serveur auto-signés (openssl, 365 j, CN paramétrable), sortie `/etc/mosquitto/certs`, `chmod 600` sur la clé.
- [ ] **Step 4: `scripts/setup-mosquitto.sh`** — root requis ; lance gen-certs ; `mosquitto_passwd` pour `backend` + `vehicle_V1..V5` (mots de passe depuis env `MOSQUITTO_PASSWORD_<user>` ou générés aléatoirement et écrits dans `config/mosquitto/credentials.generated.env`, chmod 600) ; copie ACL et conf vers `/etc/mosquitto/` ; reload mosquitto.
- [ ] **Step 5: install scripts** — NodeSource `setup_20.x` → `setup_24.x` (Node 24 LTS ; commentaire : 25.04 non maintenue, préférer 24.04/26.04 LTS) ; section mosquitto → appel de `setup-mosquitto.sh` ; test pub/sub via `mosquitto_sub/pub --cafile ... -u backend -P ...` sur 8883.
- [ ] **Step 6: `.gitignore`** — ajouter `config/mosquitto/credentials*.env`.
- [ ] **Step 7: Vérifier** — `bash -n scripts/*.sh`.

### Task 8: Clients web — envoi des jetons

**Files:**
- Modify: `terminal-chauffeur/index.html`, `terminal-chauffeur/app.js`
- Modify: `dashboard-operateur/src/config.js`, `dashboard-operateur/src/services/socket.js`, `dashboard-operateur/src/VehiclePanel.vue`
- Modify: `pwa-usager/app.js`

- [ ] **Step 1: terminal-chauffeur** — champ « Jeton d'accès » (`#sel-token`) dans l'overlay, persisté `localStorage('terminal-chauffeur:token')` ; `connect()` envoie `auth: { token }` ; `connect_error` → message « jeton requis ou invalide ».
- [ ] **Step 2: dashboard** — `config.js` : `export const OPERATOR_TOKEN = import.meta.env.VITE_OPERATOR_TOKEN || ''` ; `socket.js` : `auth: { token: OPERATOR_TOKEN }` ; `VehiclePanel.vue` : header `Authorization: Bearer ${OPERATOR_TOKEN}` sur le POST message.
- [ ] **Step 3: pwa-usager** — constante `VIEWER_TOKEN` en haut de `app.js` (commentaire : minter via `mint-token.js --role viewer`, jeton lecture seule embarqué) ; `io(SERVER, { auth: { token: VIEWER_TOKEN }, ... })`.
- [ ] **Step 4: Vérifier** — `cd dashboard-operateur && npm run build` → succès.

### Task 9: Script de test d'usurpation

**Files:**
- Create: `backend/tools/test-spoofing.js`

**Interfaces:**
- Usage : `node tools/test-spoofing.js --mode after [--broker mqtts://localhost:8883] [--api http://localhost:3001] [--socket http://localhost:3001]` (`--mode before` = comportement attendu non sécurisé).
- 3 vecteurs : (a) publish MQTT `transport/V1/position` **sans identifiants** ; (b) connexion Socket.IO **sans jeton** (attend `connect_error`) ; (c) `POST /api/vehicles/V1/message` **sans** header Authorization (attend 401).
- Rapport en tableau + code de sortie 0 si tous les vecteurs correspondent à l'attente du mode.

- [ ] **Step 1: Implémenter** le script (mqtt + socket.io-client + fetch natif Node 24).
- [ ] **Step 2: Vérifier** — `node --check tools/test-spoofing.js` ; exécution réelle contre le broker/serveur sur la VM Linux (documenté dans le rapport).

### Task 10: Vérification globale + rapport

**Files:**
- Create: `RAPPORT_CORRECTIONS.md`

- [ ] **Step 1: Vérifications** — `node --check` sur tous les fichiers JS modifiés du backend ; `cd backend && npm test` → PASS ; `npm audit --omit=dev` ; `cd dashboard-operateur && npm run build` → PASS ; `bash -n` sur les scripts (via WSL/git-bash si dispo, sinon relecture).
- [ ] **Step 2: Rédiger `RAPPORT_CORRECTIONS.md`** (FR) — tableau des livrables PRD → fichiers modifiés/créés, commandes de vérification (dont test S3 `tc netem` 2 min puis 30 min sur VM Linux, `npm test -- subscriber`, `test-spoofing.js --mode after`), écarts connus (certificats auto-signés = dev, Mongo 8.0 non fait, test réseau non exécuté ici car Windows).
