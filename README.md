# Prototype — Géolocalisation et suivi temps réel de 5 véhicules de transport urbain

Démonstrateur académique pour contexte africain. Architecture en 4 couches :
**embarquée** (Android + terminal chauffeur web), **transmission**
(MQTT/Mosquitto), **traitement** (Node.js + MongoDB + Redis), **présentation**
(PWA usager + dashboard opérateur Vue.js).

## Objectifs

- Valider une architecture logicielle générique et résiliente (MQTT +
  store-and-forward + cache temps réel).
- Vérifier les hypothèses : **H1** architecture modulaire, **H2** continuité
  de service en réseau dégradé, **H3** accessibilité sur terminaux modestes.
- Produire un MVP fonctionnel avec tests de performance et de résilience
  (S1-S6).

## Architecture

```
┌──────────────┐   MQTT QoS 1   ┌───────────────┐
│   Android    │───────────────▶│   Mosquitto   │
│ GPS + SQLite │  transport/+/  │ (8883, TLS)   │
│ (store-and-  │  position      └───────┬───────┘
│  forward)    │                        │
└──────────────┘                        ▼
                              ┌───────────────────┐
                              │   Node.js backend │──▶ MongoDB (historique GeoJSON)
                              │  (subscriber +    │──▶ Redis (dernière position, cache)
                              │   REST + Socket.IO│
                              └───────┬───────────┘
                                      │ Socket.IO (position:update, system:status)
                    ┌─────────────────┴─────────────────┐
                    ▼                                   ▼
          ┌─────────────────┐                 ┌──────────────────┐
          │  PWA usager     │                 │ Dashboard opér. │
          │  (vanilla JS +  │                 │ (Vue.js +        │
          │   Leaflet/OSM)  │                 │  Leaflet + SIO)  │
          └─────────────────┘                 └──────────────────┘
```

## Prérequis

- **VM Ubuntu 22.04 LTS** : Node.js 24.x (LTS), MongoDB 7.0, Redis 7.x,
  Mosquitto 2.0.x, Git.
- **Smartphone de test** : Infinix Hot 12 Play (4 Go RAM, Android 12, 4G)
  + émulateur Android 10 (2 Go RAM).
- (Développement local possible sous Windows/macOS pour backend, PWA et
  dashboard ; l'application Android nécessite Android Studio.)

## Installation

### Sur la VM Ubuntu (environnement complet)

```bash
sudo bash scripts/install.sh
```

Le script installe Node.js 24 (LTS), MongoDB 7.0, Redis, Mosquitto + Git, copie
`config/mosquitto.conf`, démarre les services et vérifie chacun d'eux
(`mongosh`, `redis-cli ping`, test `mosquitto_pub/sub`, `node -v`).

### Lancement (4 terminaux)

```bash
# 1. Backend (traitement) — API REST :3001 + Socket.IO + subscriber MQTT
cd backend
npm install
cp .env.example .env        # ajuster si nécessaire
npm start

# 2. Dashboard opérateur (Vue.js) — http://localhost:5173
cd dashboard-operateur
npm install
npm run dev

# 3. PWA usager — http://localhost:8000
cd pwa-usager
python3 -m http.server 8000

# 4. Terminal chauffeur — http://localhost:8001/?vehicleId=V1
cd terminal-chauffeur
python3 -m http.server 8001

# 5. Simulation des 5 véhicules (remplace l'application Android)
cd backend
npm run simulate -- --vehicles 5
```

> Sans simulation ni terminal ouvert, aucun véhicule ne publie : le backend
> attend les messages MQTT de l'app Android réelle (`transport/{vehicleId}/position`),
> du simulateur ou du terminal chauffeur (relayé par Socket.IO).

## Structure du code

```
config/
  mosquitto.conf        configuration broker MQTT (TLS 8883, auth + ACL ; voir config/mosquitto/acl)
  vehicles.json         5 véhicules, 2 lignes fictives + tracés (waypoints)
scripts/
  install.sh            installation Ubuntu 22.04 (Node, Mongo, Redis, Mosquitto, Git)
backend/                couche traitement (Node.js 24 LTS, ESM)
  server.js             bootstrap : HTTP, Express, Socket.IO, subscriber MQTT
  mqtt/subscriber.js    abonnement transport/+/position (QoS 1), validation,
                        dédoublonnage, stockage Redis + MongoDB, émission Socket.IO
  api/routes.js         GET /api/vehicles, /vehicles/positions, /vehicles/:id/position,
                        /vehicles/:id/history, /system/status, /health
  models/position.js    conversion GeoJSON (MongoDB) + format API
  utils/validate.js     validation des messages (champs, lat/long, timestamp, 0,0)
  db/mongo.js, db/redis.js   connexions + index
  socket/events.js      événements Socket.IO
  tools/                simulate.js (S1-S4), latency-check.js (S1/S2/S4), route.js
pwa-usager/             PWA usager (vanilla JS + Leaflet + OSM)
  index.html, style.css, app.js, service-worker.js, manifest.webmanifest
terminal-chauffeur/     terminal embarqué chauffeur (vanilla JS + Leaflet + Socket.IO)
  index.html, style.css, app.js, service-worker.js, manifest.webmanifest
dashboard-operateur/    dashboard opérateur (Vue 3 + Vite + Leaflet + Socket.IO)
  src/App.vue, MapView.vue, VehiclePanel.vue, services/socket.js, config.js
android/                (référence) terminal embarqué Android/Kotlin — voir ci-dessous
tests/README.md         protocoles des tests S1-S6
```

## Messages MQTT

Topic : `transport/{vehicleId}/position`, QoS 1, payload JSON :

```json
{
  "vehicleId": "V1",
  "latitude": 5.3364,
  "longitude": -4.0266,
  "timestamp": "2026-07-31T10:00:00.000Z",
  "speed": 34.5,
  "synced": false
}
```

Le serveur valide, dédoublonne (timestamp strict), archive dans MongoDB
(historique GeoJSON indexé), met à jour Redis (dernière position, TTL 12 h)
et diffuse `position:update` en Socket.IO.

## API REST

| Route | Description |
|---|---|
| `GET /api/vehicles` | Métadonnées (lignes + véhicules) |
| `GET /api/vehicles/positions` | Dernière position de chaque véhicule |
| `GET /api/vehicles/:id/position` | Dernière position d'un véhicule |
| `GET /api/vehicles/:id/history?limit=50` | Historique (GeoJSON) |
| `POST /api/vehicles/:id/message` | Message opérateur → chauffeur `{ text, operator }` |
| `GET /api/system/status` | État broker + compteurs par véhicule |
| `GET /api/health` | Healthcheck |

## Terminal embarqué chauffeur (web)

`terminal-chauffeur/` (port 8001) réunit les deux rôles de la couche embarquée
dans le navigateur :

- **Émetteur** : position simulée (parcours de la ligne) ou GPS réel,
  envoyée au backend par Socket.IO (`terminal:position`), qui la **relaie sur
  MQTT** `transport/{vehicleId}/position` — le pipeline de traitement reste
  inchangé. En cas de coupure, les positions sont mises en **buffer
  store-and-forward** (localStorage) puis rejouées à la reconnexion.
- **Affichage conducteur** : carte Leaflet (tracé de la ligne, arrêts,
  prochain arrêt, vitesse), état de la connexion et du buffer.
- **Messages opérateur** : reçus en Socket.IO (`driver:message`) ; un message
  envoyé pendant la déconnexion est conservé dans Redis et délivré à la
  reconnexion. Publiés aussi sur MQTT `command/{vehicleId}/announcement`.

## Dashboard opérateur — code couleur

- 🟢 **normal** : position reçue depuis < 45 s
- 🟠 **retard modéré** : 45 s - 3 min
- 🔴 **retard significatif ou coupure** : > 3 min

Seuils configurables dans `dashboard-operateur/src/config.js`.

## Terminal embarqué Android (référence)

L'application Android (Kotlin) n'est pas compilée dans ce dépôt mais son
architecture est décrite dans `android/README.md` :

- `GpsCollector` : `FusedLocationProviderClient`, relevé GPS toutes les 30 s
  en arrière-plan.
- `LocalDatabase` : buffer SQLite (`synced=false`) — **store-and-forward**.
- `MqttClient` : Paho, QoS 1, `cleanSession=false`, keep-alive 60 s,
  reconnexion automatique 10 s ; publication puis passage `synced=true`.
- `SyncService` : flush du buffer à la reconnexion.

## Tests & évaluation

Protocoles détaillés dans `tests/README.md` :

| Test | Description | Outils |
|---|---|---|
| S1 | Nominal — 5 véhicules, 60 min | `npm run latency -- 60 5000` |
| S2 | Réseau dégradé (2G/Edge) | `simulate --latency 800 --loss 10` |
| S3 | Coupure 30 min — store-and-forward | `simulate --offline-min 30` |
| S4 | Montée en charge (5/10/20) | `simulate --vehicles N --interval 5000` |
| S5 | Terminal limité (PWA, 2-4 Go RAM) | Chrome DevTools / PageSpeed |
| S6 | Disponibilité 48 h | `systemctl`, `/api/system/status` |

## Sécurité (corrections PRD 2026-12-10 — voir `RAPPORT_CORRECTIONS.md`)

- Broker Mosquitto : TLS obligatoire sur **8883** (1883 fermé), `allow_anonymous
  false` + `password_file`, **ACL par véhicule** (`config/mosquitto/acl`) ;
  provisionnement via `sudo bash scripts/setup-mosquitto.sh`.
- Socket.IO : middleware JWT à la connexion (`auth: { token }`) ; un terminal
  `driver` ne peut agir que pour le `vehicleId` de son jeton.
- API REST : routes d'écriture protégées (jeton rôle `operator`, 401/403) ;
  routes de lecture publiques (PWA usager). Jetons mintés via
  `node backend/tools/mint-token.js --role <driver|operator|viewer>`.
- Traitement hors ordre (S3) : **toute position valide est écrite dans
  MongoDB** (index unique `{ vehicleId, timestamp }` = dédoublonnage) ; Redis
  et Socket.IO ne sont mis à jour que si le timestamp est plus récent
  (`stats.reordered` sinon, sans perte).
- Validation : horodatage à plus de **24 h dans le passé** rejeté (60 s dans le
  futur toujours rejeté).
- Test d'usurpation : `node backend/tools/test-spoofing.js --mode after`.

## Mise en route sécurisée : identifiants et jetons

Le broker et l'API refusent tout accès sans identifiant. Après
`sudo bash scripts/install.sh` (ou `scripts/setup-mosquitto.sh`), à faire **une fois par
environnement** (les valeurs ci-dessous sont des exemples ; ne jamais committer de secret) :

1. **Mots de passe MQTT** : générés dans `config/mosquitto/credentials.generated.env`
   (gitignored), un compte par rôle : `backend`, `probe`, `vehicle_V1` … `vehicle_V5`.
2. **Backend** : copier `backend/.env.example` en `backend/.env` ; renseigner `MQTT_USERNAME=backend`,
   `MQTT_PASSWORD`, `MQTT_CA_FILE` (voir le fichier généré) et un secret JWT :
   `JWT_SECRET=$(openssl rand -hex 32)`. Renseigner `SOCKET_CORS_ORIGIN` avec les origines réelles
   (PWA, dashboard, terminal), séparées par des virgules.
3. **Minter les jetons** (le secret `JWT_SECRET` du backend doit être exporté dans le même shell,
   durée par défaut 24 h, `--expires 168h` pour une démonstration d'une semaine) :

   | Client | Commande | Où le renseigner |
   |---|---|---|
   | PWA usager | `node backend/tools/mint-token.js --role viewer` | constante `VIEWER_TOKEN` de `pwa-usager/app.js` (**ne pas committer** le fichier modifié) |
   | Dashboard opérateur | `node backend/tools/mint-token.js --role operator` | `dashboard-operateur/.env.local` : `VITE_OPERATOR_TOKEN=<jeton>` (puis relancer `npm run dev` ou `npm run build`) |
   | Terminal chauffeur Vx | `node backend/tools/mint-token.js --role driver --vehicle V1` | champ « jeton » de l'écran d'accueil du terminal |
   | Sonde de latence | `node backend/tools/mint-token.js --role viewer` | variable `PROBE_TOKEN` (voir `tests/README.md`) |

4. **Sans jeton valide**, Socket.IO refuse la connexion : la PWA et le dashboard n'affichent alors
   pas les mises à jour en direct (les lectures REST publiques restent possibles).

Limites de ce dispositif (à ne pas présenter comme une authentification de production) :
le jeton `viewer` est lisible par tout visiteur de la PWA, le jeton `operator` est contenu dans le
bundle du dashboard, et l'identité MQTT repose sur login/mot de passe sans certificat client. Voir
`RAPPORT_CORRECTIONS.md` §8.

## Limites connues (prototype)

- Certificats auto-signés en développement (Let's Encrypt recommandé en
  production) ; `JWT_SECRET` de secours hors production uniquement.
- Le front-end marque un véhicule inactif après 2 min sans position reçue
  (seuil `STALE_MS`).
