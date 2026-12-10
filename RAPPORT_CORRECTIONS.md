# RAPPORT_CORRECTIONS.md — Corrections critiques du prototype (PRD 2026-12-10)

Date : 2026-12-10. Référence : PRD « Corrections critiques du prototype (étapes 1 et 2) »
(rapport de relecture du 2026-12-06, Dr. ATTA Amanvon Ferdinand).
Design : `docs/superpowers/specs/2026-12-10-corrections-critiques-design.md` —
Plan : `docs/superpowers/plans/2026-12-10-corrections-critiques.md`.

---

## 1. Correction du traitement hors ordre (S3) — perte de données

**Problème** : dans `backend/mqtt/subscriber.js`, un message dont l'horodatage était
antérieur à la dernière position connue était compté `stats.reordered` puis **rejeté
avant l'écriture MongoDB** → 55 messages perdus sur 55 rejoués en scénario S3.

**Correction** (`backend/mqtt/subscriber.js`, handler extrait en
`createMessageHandler` testable) :

```
réception → validation → ÉCRITURE MongoDB systématique (même horodatage ancien)
→ dédoublonnage par index unique { vehicleId, timestamp } (erreur 11000 → duplicates++)
→ Redis + Socket.IO UNIQUEMENT si timestamp > dernière position connue
→ sinon stats.reordered++ (mais le message EST enregistré)
```

| Situation | MongoDB | Redis | Socket.IO | Statistique |
|---|---|---|---|---|
| Valide, timestamp récent | ✅ | ✅ | ✅ | `accepted++` |
| Valide, timestamp ancien (rejeu) | ✅ | ❌ | ❌ | `reordered++` (accepté) |
| Doublon (vehicleId + timestamp) | ❌ index unique | — | — | `duplicates++` |
| Invalide | ❌ | ❌ | ❌ | `rejected++` avec raison |

Détails :
- La « dernière position connue » est suivie en mémoire (`Map lastTsByVehicle`),
  amorcée depuis Redis — robuste à l'expiration du TTL Redis (12 h).
- `backend/db/mongo.js` : l'index **unique** `{ vehicleId: 1, timestamp: -1 }` est
  créé en premier ; en cas d'échec (doublons préexistants), avertissement explicite
  « dédoublonnage DÉSACTIVÉ » + index simple de secours.

**Tests** : `backend/tests/subscriber.test.js` (8 cas, mocks Mongo/Redis/io),
notamment « message en retard toujours écrit dans Mongo, `reordered++`, sans Redis
ni Socket.IO » et « accepted + reordered + duplicates + rejected = received ».
Résultat local : **25/25 tests OK** (`cd backend && npm test`).

---

## 2. Sécurisation du prototype

### 2.1 Broker MQTT — `config/mosquitto.conf`

| Paramètre | Avant | Après |
|---|---|---|
| `allow_anonymous` | `true` | `false` |
| `password_file` | absent | `/etc/mosquitto/passwd` |
| `acl_file` | absent | `/etc/mosquitto/acl` |
| Port 1883 | ouvert | **fermé** (commenté) |
| Port 8883 | mentionné | **actif TLS** (`cafile`/`certfile`/`keyfile`) |

### 2.2 ACL — `config/mosquitto/acl` (créé)

Chaque véhicule ne publie que sur son topic (`user vehicle_V1` →
`topic write transport/V1/position`, idem V2–V5) ; `user backend` →
`topic read transport/+/position` + `topic write command/+/announcement`
(le publisher relaie les annonces — ajout justifié par `mqtt/publisher.js`) ;
`user probe` → `topic write transport/PROBE/position` (sonde de latence).
**Mise à jour (revue du 2026-12-10)** : `user backend` a aussi `topic write transport/+/position`,
car le backend relaie sur MQTT les positions du terminal chauffeur web (Socket.IO → MQTT) ; sans ce
droit le broker acceptait la publication mais ne la délivrait pas (positions perdues en silence, alors
que le terminal recevait `ack ok`). Conséquence à inscrire dans le modèle de menace : **la
compromission du backend (ou de ses identifiants MQTT) permet d'usurper tous les véhicules**. Les ACL
par véhicule restent nécessaires : elles protègent le chemin MQTT direct (Android, simulateur).

### 2.3 TLS — `scripts/gen-certs.sh` + `scripts/setup-mosquitto.sh` (créés)

Certificats auto-signés (CA + serveur, 365 j) dans `/etc/mosquitto/certs` ;
utilisateurs `backend`, `probe`, `vehicle_V1..V5` créés avec `mosquitto_passwd`
(mots de passe depuis `MOSQUITTO_PASSWORD_*` ou générés dans
`config/mosquitto/credentials.generated.env`, gitignored) ; ACL et config copiées,
service redémarré. Les clients MQTT utilisent `MQTT_URL=mqtts://…`,
`MQTT_USERNAME`/`MQTT_PASSWORD` et `MQTT_CA_FILE` (voir `backend/.env.example`,
créé — il était référencé par `install.sh` mais absent ; `mqtt/client-options.js`
centralise ces options pour subscriber/publisher/simulate/latency-check).

### 2.4 Socket.IO — `backend/socket/events.js`

Middleware `io.use()` : jeton JWT requis dans `auth.token` à la connexion, sinon
connexion refusée. Anti-usurpation : `terminal:register` et `terminal:position`
exigent `role === 'driver'` **et** `auth.vehicleId === payload.vehicleId`.
Vérifié en intégration (`tests/auth.test.js`) : driver V2 → V1 refusé, driver V1 → V1 OK.

### 2.5 API REST — `backend/api/routes.js` + `backend/api/middleware/auth.js`

`POST /api/vehicles/:id/message` protégée par `requireAuth` + `requireRole('operator')`
(401 sans jeton, 403 avec mauvais rôle, 201 avec jeton operator — testé).
Routes de lecture **publiques** (choix validé : la PWA usager lit sans jeton).

### 2.6 Jetons JWT — `backend/auth/jwt.js`, `backend/tools/mint-token.js`

JWT HS256 (`jsonwebtoken@^9`), secret `JWT_SECRET` (obligatoire en production ;
secret de secours + warning hors production). Rôles `driver` / `operator` / `viewer`.
Mint : `node backend/tools/mint-token.js --role driver --vehicle V1`.
Clients web mis à jour : terminal chauffeur (champ jeton dans l'overlay, handshake
`auth.token`), dashboard (`VITE_OPERATOR_TOKEN`, header `Authorization: Bearer` sur
le POST), PWA usager (jeton `viewer` en lecture seule).

### 2.7 Validation renforcée — `backend/utils/validate.js`

Nouveau rejet : horodatage à plus de **24 h dans le passé**
(`MAX_PAST_SKEW_MS`), anti-injection de fausses positions historiques ;
60 s dans le futur conservé (`MAX_FUTURE_SKEW_MS`). Testé.

### 2.8 Test d'usurpation — `backend/tools/test-spoofing.js` (créé)

Trois vecteurs sans identifiants : publish MQTT anonyme `transport/V1/position`,
connexion Socket.IO sans jeton, `POST /api/vehicles/V1/message` sans
`Authorization`. `--mode before` (démonstration) / `--mode after` (tous refusés,
code de sortie 0). À exécuter sur la VM Linux avec broker+backend actifs :
`node backend/tools/test-spoofing.js --mode after`.

---

## 3. Dépendances et versions

- **Node.js** : scripts d'install (22.04 et 25.04) passent de NodeSource 20.x à
  **24.x LTS** (Node 20 EOL avril 2026). Commentaire ajouté : 25.04 non maintenue,
  préférer 24.04/26.04 LTS pour la VM de test. Environnement local utilisé : Node 24.14.
- **Dépendances backend** (`npm audit --omit=dev`) : 10 → **5 vulnérabilités** ;
  la **critique** (driver MongoDB < 7.8.0, validation SRV) corrigée via
  `mongodb@^7.10.0` ; montées mineures : express 4.22.2, socket.io 4.8.3,
  mqtt 5.15.2, ioredis 5.11.1, qs 6.17.2. Restent 5 vulnérabilités mineures
  dans des chaînes épinglées (qs d'express 4, ws de mqtt/socket.io-client
  outils) — remédiation = Express 5 / maj outils, **hors périmètre de ce PRD**.
- **MongoDB serveur 8.0 LTS** : optionnel selon le PRD, **non fait** (7.0 conservé ;
  le driver 7.x reste compatible).
- **Mosquitto** : 2.0.x (dernière dispo) — inchangé.

---

## 4. Livrables

| Fichier PRD | Statut |
|---|---|
| `backend/mqtt/subscriber.js` | ✅ corrigé (écriture MongoDB systématique, handler testable) |
| `config/mosquitto.conf` | ✅ sécurisé (TLS 8883 seul, auth, ACL) |
| `config/mosquitto/acl` | ✅ créé (ACL par véhicule) |
| `backend/socket/events.js` | ✅ middleware JWT + anti-usurpation |
| `backend/routes/*.js` | ✅ `api/routes.js` : écriture protégée (401/403) |
| `backend/utils/validate.js` | ✅ seuil 24 h dans le passé |
| `backend/tools/test-spoofing.js` | ✅ créé (3 vecteurs, --mode before/after) |
| `RAPPORT_CORRECTIONS.md` | ✅ ce fichier |

Fichiers ajoutés : `backend/auth/jwt.js`, `backend/api/middleware/auth.js`,
`backend/mqtt/client-options.js`, `backend/tools/mint-token.js`,
`backend/.env.example`, `backend/tests/{validate,subscriber,auth}.test.js`,
`config/mosquitto/acl`, `scripts/gen-certs.sh`, `scripts/setup-mosquitto.sh`,
`docs/superpowers/specs/2026-12-10-corrections-critiques-design.md`,
`docs/superpowers/plans/2026-12-10-corrections-critiques.md`.
Fichiers modifiés : `backend/db/mongo.js`, `backend/api/routes.js`,
`backend/mqtt/publisher.js`, `backend/tools/simulate.js`, `backend/tools/latency-check.js`,
`backend/package.json` (+ `jsonwebtoken`, script `test`), `backend/package-lock.json`,
`scripts/install.sh`, `scripts/install-ubuntu-25.04.sh`, `.gitignore`,
`terminal-chauffeur/{index.html,app.js,style.css}`,
`dashboard-operateur/src/{config.js,services/socket.js,VehiclePanel.vue}`,
`pwa-usager/app.js`, `README.md`.

---

## 5. Vérifications effectuées / à refaire sur la VM Linux

Effectuées ici (Windows, Node 24.14, sans Mongo/Redis/Mosquitto) :

```bash
cd backend && npm test                 # 25/25 OK (subscriber S3, validate, auth intégrée)
node --check <chaque fichier JS modifié> # OK
cd dashboard-operateur && npm run build  # OK (vite)
npm audit --omit=dev (backend)           # 10 -> 5 vulns, critique corrigée
bash -n scripts/*.sh                     # OK (via Git Bash)
node tools/mint-token.js --role driver --vehicle V1  # mint + vérif OK
```

À refaire sur la VM Linux (MongoDB + Redis + Mosquitto) :

```bash
# 1. Tests unitaires du subscriber
cd backend && npm test -- tests/subscriber.test.js

# 2. Provisionnement du broker sécurisé
sudo bash scripts/setup-mosquitto.sh     # puis renseigner backend/.env

# 3. Test S3 corrigé (2 min d'abord)
sudo tc qdisc add dev eth0 root netem loss 100%
# attendre 2 min, puis :
sudo tc qdisc del dev eth0 root
# compter dans MongoDB :
#   db.positions.count({ timestamp: { $gte: <début coupure>, $lte: <fin coupure> } })
# attendu : compte = messages émis pendant la coupure, reordered = idem,
#           accepted + reordered = total reçu, aucun rejet pour hors-ordre

# 4. Test d'usurpation
node backend/tools/test-spoofing.js --mode after   # les 3 vecteurs doivent être REFUSÉS

# 5. Test S3 sur 30 min (idem, avec --offline-min 30 côté simulateur)
```

## 6. Écarts et points d'attention

- Certificats **auto-signés** : développement uniquement ; Let's Encrypt recommandé
  en production (documenté dans `config/mosquitto.conf` et `gen-certs.sh`).
- `JWT_SECRET` a un secret de secours **hors production uniquement** (warning au
  démarrage) ; en `NODE_ENV=production`, l'absence de `JWT_SECRET` fait échouer.
- Le dédoublonnage repose désormais entièrement sur l'index unique MongoDB :
  si des doublons préexistants empêchent sa création au démarrage, un warning
  explicite est émis (« dédoublonnage DÉSACTIVÉ »).
- La sonde de latence publie sur `transport/PROBE/position` : un utilisateur MQTT
  `probe` a été ajouté à l'ACL (non prévu dans le PRD, nécessaire au fonctionnement
  de `tools/latency-check.js`).
- Le test S3 avec `tc netem` et le test d'usurpation contre le vrai broker n'ont
  **pas pu être exécutés ici** (poste Windows sans broker) : procédure en §5.
- MongoDB serveur 8.0 LTS : non migré (optionnel selon PRD).


---

## 7. Revue post-correction (2026-12-10) — défauts trouvés et corrigés

Une relecture du dépôt après le commit `d707efc` a mis en évidence deux défauts et un point faible,
corrigés ci-dessous.

| # | Défaut | Correction | Vérification |
|---|---|---|---|
| 1 | L'utilisateur MQTT `backend` n'avait pas le droit d'écrire sur `transport/+/position` : les positions du terminal web (relais Socket.IO → MQTT) étaient perdues en silence, le terminal recevant pourtant `ack ok`. | `config/mosquitto/acl` : ajout de `topic write transport/+/position` pour `backend` (cf. §2.2). | Essai sur un broker Mosquitto réel : ancienne ACL → position non enregistrée ; nouvelle ACL → enregistrée. |
| 2 | Le subscriber ne comparait pas le `vehicleId` du message à celui du topic : un véhicule authentifié (V1) pouvait publier sur son topic avec `vehicleId: V2`. | `mqtt/subscriber.js` : `vehicleIdFromTopic()` + rejet (`rejected++`) si le topic est mal formé (≠ 3 segments, préfixe/suffixe inattendu, segment vide) ou si les identifiants diffèrent. | 12 tests unitaires ajoutés (`tests/subscriber.test.js`) ; 4ᵉ vecteur de `test-spoofing.js`. |
| 3 | Si l'index unique `{vehicleId, timestamp}` ne pouvait pas être créé, le serveur basculait sur un index simple : l'écriture systématique créait alors des doublons (H2 invérifiable). | `db/mongo.js` : l'échec devient une erreur fatale (`err.fatal`), `server.js` arrête le processus (code 1) au lieu de réessayer. | Revue de code (non exécuté contre un vrai MongoDB). |

Ajouts demandés par le rapport de relecture :

- **Limitation de débit** (`utils/rate-limit.js`, fenêtre fixe en mémoire, sans dépendance) :
  API REST 300 req/min/IP ; `POST /message` 10/min/IP, appliquée **avant** l'authentification
  (borne aussi les essais de jetons) ; handshakes Socket.IO 30/min/IP ; `terminal:position`
  10 par 10 s et par connexion (émission nominale : 1 toutes les 30 s). Seuils surchargeables
  (`RATE_LIMIT_*`, voir `.env.example`). Tests : `tests/rate-limit.test.js`.
- **Durée des jetons JWT** : 720 h → **24 h** par défaut (`--expires` pour surcharger).
- **`tools/test-spoofing.js`** : 4ᵉ vecteur — client authentifié V1 publiant sur son topic avec
  `vehicleId: V2`. Le succès de l'attaque est constaté côté serveur (une position de V2 portant
  l'horodatage-témoin apparaît dans `GET /api/vehicles/V2/history`). Le broker **accepte** la
  publication (l'ACL ne voit pas le contenu) : seul le contrôle topic/`vehicleId` l'arrête. Sans
  identifiants véhicule en mode `after`, le vecteur est « NON EXÉCUTÉ » et le code de sortie est 2.

Vérification de ce lot (poste de développement, MongoDB et Redis **simulés en mémoire**, broker
Mosquitto et Socket.IO **réels**) : `npm test` 43/43 ; test d'usurpation `--mode after` : 4 vecteurs
refusés avec le code corrigé ; avec l'ancien subscriber (sans contrôle topic/`vehicleId`) le 4ᵉ
vecteur **réussit** (le test détecte donc bien le défaut).

## 8. Limites déclarées (à reprendre dans le mémoire)

Le prototype met en œuvre un **contrôle d'accès de prototype**, pas une authentification de
production. Il ne faut pas parler d'« authentification opérateur » sans ces réserves :

- **Jeton `viewer` public** : il est embarqué dans la PWA usager, donc connu de tout visiteur ;
  il ne protège que contre les connexions sans aucun jeton.
- **Jeton `operator` extractible** : `VITE_OPERATOR_TOKEN` est injecté dans le bundle du dashboard ;
  quiconque charge le dashboard peut le lire. Il n'y a pas de connexion opérateur (login).
  Durée réduite à 24 h mais le jeton reste partagé et non révocable (secret unique HS256).
- **Identité MQTT par login/mot de passe**, sans certificat client (`require_certificate false`) :
  une identité par véhicule, pas de certificat par terminal. Certificats serveur auto-signés.
- **Backend à privilèges larges** : `write transport/+/position` (cf. §2.2). Sa compromission
  permet d'usurper tous les véhicules.
- **Rejeu < 24 h par un acteur authentifié** : un rejeu de messages déjà enregistrés est neutralisé
  par l'index unique (`duplicates++`), mais un acteur authentifié peut injecter des positions
  *nouvelles* datées de moins de 24 h pour son propre véhicule ; l'horodatage n'est pas signé.
- **Limitation de débit** : en mémoire, par IP, un seul processus, compteurs perdus au
  redémarrage ; derrière un reverse proxy la clé IP doit être adaptée. Ne protège pas d'un déni de
  service distribué.
- **Concurrence Redis (cas rare)** : deux messages du même véhicule traités en parallèle peuvent
  laisser en cache une position légèrement plus ancienne (le test `ts > dernière position` et
  l'écriture Redis ne sont pas atomiques). Remédiation possible : comparaison conditionnelle du
  timestamp dans un script Lua (ou `WATCH`). L'historique MongoDB n'est pas concerné.
- Lectures REST publiques (choix assumé pour la PWA usager) : les positions sont visibles de tous.

## 9. Niveaux de preuve (pour le chapitre IV)

| Niveau | Nature | Statut actuel |
|---|---|---|
| Tests automatisés avec doubles (mocks) | Logique du handler, validation, authentification, limitation de débit : `npm test` 43/43 | Fait — **ne constitue pas un résultat expérimental** |
| Essais de bout en bout sur la VM (MongoDB + Redis + Mosquitto TLS réels) | S3 (comptage MongoDB, 2 puis 30 min), `test-spoofing.js` avant/après (4 vecteurs), S1, S2 (`tc netem`), S4, S5, bande passante | **À produire** — seuls ces essais sont à présenter comme résultats |

Le plan de suivi garde S3 et la sécurité « en cours » tant que ces sorties n'existent pas.

## 10. Mise à jour de la documentation et du simulateur (2026-12-10, second lot)

- **Simulateur** (`backend/tools/simulate.js`) : ajout de `--vehicle-ids` (ex. `--vehicle-ids V2`).
  Avec les ACL par véhicule, il faut une instance par véhicule avec son compte ; or l'ancienne
  option `--vehicles 1` désignait toujours V1, et deux instances lancées au même instant pouvaient
  partager un `clientId`. `clientId` désormais unique. Vérifié sur un broker réel : V1 et V2
  publient sur leurs topics ; un compte `vehicle_V1` publiant pour V3 est ignoré **sans erreur** par le
  broker (le compteur « Émis » ne prouve donc pas la livraison : seul le comptage MongoDB fait foi).
- **`tests/README.md`** réécrit pour le prototype sécurisé : un compte MQTT par véhicule, S2 par
  `tc netem` (et non `--loss`), S3 mesuré dans MongoDB (comptage, écart maximal, doublons), S5 en
  HTTPS et 3G simulée, test d'usurpation à 4 vecteurs (avant/après).
- **`README.md`** : schéma (TLS 8883), Node.js 24 LTS, section « Mise en route sécurisée »
  (génération et emplacement des jetons).
- **`docs/memoire-chapitre3.md`** : sections III.5.2 (broker), III.5.3 (validation, dédoublonnage,
  hors-ordre) et III.6.4 alignées sur le code actuel. Les blocs cités (`> « … »`) sont le texte
  d'origine du mémoire et n'ont pas été modifiés : à relire.
- **`docs/plan-implementation.md`** : bandeau « document historique » (décrit la première version).
- **Limite constatée, non corrigée** : `config/vehicles.json` ne contient que 5 véhicules ; les
  paliers S4 à 10 et 20 véhicules ne sont pas réalisables sans étendre configuration, comptes et ACL.
