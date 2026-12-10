# Design — Corrections critiques du prototype (PRD du 2026-12-10)

Date : 2026-12-10. Source : PRD « Corrections critiques du prototype (étapes 1 et 2) ».
Approuvé par le partenaire humain le 2026-12-10 (4 décisions : JWT signés + CLI, GET publiques, 8883 TLS seul, périmètre complet).

## Intent et pourquoi

Rapport de relecture du 2026-12-06 : deux points bloquants avant réécriture du mémoire.
1. **Perte de données S3** : au rejeu store-and-forward, les messages hors ordre sont rejetés avant MongoDB (`backend/mqtt/subscriber.js`) → 55/55 perdus.
2. **Absence de sécurité** : MQTT anonyme en clair (1883), pas d'auth REST/Socket.IO → usurpation de positions possible.

## Objectifs

- Toute position valide est **toujours écrite dans MongoDB**, même avec un horodatage ancien (rejeu).
- Redis (cache temps réel) et Socket.IO ne sont mis à jour que si `timestamp > dernière position connue`.
- Statistiques : `accepted` (récent), `reordered` (en retard mais **enregistré**), `duplicates` (index unique), `rejected` (invalide).
- Broker MQTT : `allow_anonymous false`, `password_file`, `acl_file`, TLS sur 8883 uniquement (1883 fermé).
- Socket.IO : middleware JWT à la connexion ; le terminal ne peut s'enregistrer/émettre que pour le `vehicleId` de son jeton.
- REST : routes d'écriture protégées par jeton `operator` ; routes de lecture publiques (PWA usager).
- `validate.js` : rejeter les horodatages à plus de 24 h dans le passé (garder 60 s dans le futur).
- Script `backend/tools/test-spoofing.js` démontrant le refus après sécurisation.

## Non-objectifs

- Pas de mTLS (certificats clients) — `require_certificate false`.
- Pas de stockage serveur des jetons (vérification par signature HS256 seule).
- Pas de migration MongoDB 8.0 (optionnel selon PRD) — reste en 7.0.
- Pas de réécriture du mémoire.

## Approches retenues (décidées avec le partenaire)

| Choix | Décision |
|---|---|
| Jetons | JWT HS256 (`JWT_SECRET` env), claims `{role, vehicleId?}`, mint via `backend/tools/mint-token.js`, vérif par signature |
| Routes GET | Publiques ; écritures → `requireRole('operator')` |
| MQTT | 8883 TLS (certs auto-signés via `scripts/gen-certs.sh`), 1883 fermé, `password_file` + `acl_file` |
| Périmètre | Backend + config + clients web (terminal, dashboard) + scripts d'install (Node 24 LTS, provisioning mosquitto) |

## Conception détaillée

### 1. `backend/mqtt/subscriber.js` — écriture systématique

Nouveau flux du handler message :

```
JSON.parse (échec → rejected++) → validatePosition (échec → rejected++)
→ insertOne MongoDB (erreur 11000 → duplicates++, arrêt)
→ ts > lastTs[véhicule] ? (Redis set + io.emit + accepted++) : (reordered++, log)
```

- `lastTs` suivi en mémoire (`Map<vehicleId, ms>`), initialisé depuis Redis au premier message — robuste à l'expiration du TTL Redis (12 h).
- Export d'un handler testable : `createMessageHandler({ positions, redis, io, stats, log, vehiclesById })` + `startMqttSubscriber` qui le branche sur `client.on('message')`.
- Client MQTT : `username`/`password` depuis `MQTT_USERNAME`/`MQTT_PASSWORD` ; si URL `mqtts://` ou `MQTT_CA_FILE` défini → `ca` lu + `rejectUnauthorized: true`.

### 2. `backend/db/mongo.js`

Index unique `{ vehicleId: 1, timestamp: -1 }` créé en premier (échec → warning explicite, pas de fallback silencieux sur l'unicité). Index `2dsphere` conservé.

### 3. `backend/utils/validate.js`

Ajout `MAX_PAST_SKEW_MS = 24 * 3600 * 1000` : `Date.now() - ts > 24 h` → erreur « timestamp trop ancien ». Constantes exportées pour les tests.

### 4. Authentification

- `backend/auth/jwt.js` : `signToken(payload, secret)`, `verifyToken(token, secret)` (HS256 via `jsonwebtoken`), rôles `driver` / `operator` / `viewer`.
- `backend/api/middleware/auth.js` : `requireAuth` (401 si jeton absent/invalide, header `Authorization: Bearer`), `requireRole(role)` (403).
- `backend/socket/events.js` : `io.use()` vérifie `socket.handshake.auth.token` (connexion refusée sinon) ; `terminal:register` et `terminal:position` exigent rôle `driver` **et** `token.vehicleId === payload.vehicleId` (anti-usurpation).
- `backend/tools/mint-token.js` : CLI `node tools/mint-token.js --role driver --vehicle V1 [--expires 720h]`.
- `backend/.env.example` créé (référencé par install.sh mais absent) : `JWT_SECRET`, `MQTT_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD`, `MQTT_CA_FILE`, etc.

### 5. `backend/api/routes.js`

`POST /api/vehicles/:id/message` → `requireAuth, requireRole('operator')`. GET inchangés (publics).

### 6. Broker MQTT

- `config/mosquitto.conf` : `listener 8883 0.0.0.0` + `cafile/certfile/keyfile`, `allow_anonymous false`, `password_file /etc/mosquitto/passwd`, `acl_file /etc/mosquitto/acl`, persistance conservée. 1883 commenté (fermé).
- `config/mosquitto/acl` (nouveau) : `user vehicle_V1..V5` → `topic write transport/Vx/position` ; `user backend` → `topic read transport/+/position` + `topic write command/+/announcement`. Généré depuis `config/vehicles.json`.
- `scripts/gen-certs.sh` : CA + certificat serveur auto-signés dans `/etc/mosquitto/certs`.
- `scripts/setup-mosquitto.sh` : génère certs, `mosquitto_passwd` pour `backend` + `vehicle_Vx` (mots de passe depuis env `MOSQUITTO_PASSWORD_*` ou générés et écrits dans `config/mosquitto/credentials.example.env`), copie l'ACL.
- `scripts/install.sh` + `install-ubuntu-25.04.sh` : Node 20.x → **24.x LTS** ; appel de `setup-mosquitto.sh` ; test pub/sub via 8883 avec identifiants.

### 7. Clients

- `backend/mqtt/publisher.js`, `tools/simulate.js` : identifiants/TLS env ou args (`--username --password --ca`).
- `terminal-chauffeur/app.js` : champ « jeton » dans l'overlay de sélection (stocké `localStorage`), envoyé dans le handshake Socket.IO `auth: { token }`.
- `dashboard-operateur/src/services/socket.js` + `config.js` : jeton opérateur via `import.meta.env.VITE_OPERATOR_TOKEN` (fallback saisie), `auth: { token }`.
- `dashboard-operateur` : envoi de message avec header `Authorization: Bearer` (vérifier `VehiclePanel.vue`).
- `pwa-usager` : inchangé (lecture publique).

### 8. Tests

- `backend/tests/subscriber.test.js` (`node --test`, mocks Mongo/Redis/io) : les 4 lignes du tableau PRD (récent → accepted+Mongo+Redis+emit ; ancien → reordered+Mongo, pas Redis/emit ; doublon → duplicates, pas de 2e écriture ; invalide → rejected).
- `backend/tests/validate.test.js` : seuil 24 h passé / 60 s futur.
- `package.json` : `"test": "node --test tests/"`, dépendance `jsonwebtoken`.
- `backend/tools/test-spoofing.js` : `--mode before|after` — tente (a) publish MQTT `transport/V1/position` sans identifiants, (b) connexion Socket.IO sans jeton, (c) `POST /api/vehicles/V1/message` sans jeton ; rapporte succès/échec vs attente.

### 9. Livrables

Fichiers PRD + `RAPPORT_CORRECTIONS.md` (récap, commandes de vérification, écarts : test S3 `tc netem` à faire sur VM Linux, Mongo 8.0 non fait, certificats auto-signés = dev uniquement).

## Contraintes

- JS ESM, pas de TypeScript ; style existant (français dans les logs/commentaires, `log()` horodaté).
- `node --check` comme proxy lint ; dashboard : `npm run build` doit passer.
- Réponses et docs en français ; blocs de code fidèles.
