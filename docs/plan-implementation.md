> **Document historique (plan initial).** Il décrit la première version du prototype
> (broker sur le port 1883 en accès anonyme, Node.js 20, rejet des messages hors ordre) et
> **ne reflète plus le code actuel**, corrigé le 2026-12-10 : broker TLS 8883 avec authentification
> et ACL, jetons JWT, écriture systématique des positions hors ordre, Node.js 24 LTS. Se référer à
> `README.md` et à `RAPPORT_CORRECTIONS.md`.

# PLAN D'IMPLÉMENTATION — Prototype de suivi temps réel de 5 véhicules de transport urbain

## 1. VUE D'ENSEMBLE DU PROJET

### 1.1. Objectif du plan d'implémentation

Ce document constitue le guide technique complet pour la réalisation du
prototype fonctionnel décrit dans le mémoire. Il couvre l'ensemble des étapes,
depuis la préparation de l'environnement de développement jusqu'aux tests de
performance, en passant par le développement de chaque composant logiciel.
Chaque étape est accompagnée du code source commenté, des fichiers de
configuration et des commandes nécessaires à sa réalisation.

### 1.2. Périmètre du prototype

Le prototype couvre le suivi simulé de cinq véhicules sur deux lignes fictives
du réseau de transport urbain d'Abidjan. Il comprend :

- Une application Android (Kotlin) jouant le rôle de terminal embarqué dans le véhicule
- Un broker MQTT (Eclipse Mosquitto) assurant le routage des messages
- Un serveur applicatif (Node.js) assurant le traitement, la validation et le stockage
- Une base de données MongoDB pour la persistance historique
- Un cache Redis pour l'accès temps réel
- Une PWA (Progressive Web App) pour les usagers
- Un tableau de bord web (Vue.js) pour les opérateurs

### 1.3. Flux de données global

```
┌─────────────────┐     MQTT      ┌──────────────┐     Interne     ┌──────────────┐
│  Smartphone     │──────────────▶│   Mosquitto  │───────────────▶│   Node.js    │
│  Chauffeur      │   QoS 1       │   Broker     │   Subscribe     │   Serveur    │
│  (App Android)  │               │   Port 1883  │                 │   Port 3001  │
└─────────────────┘               └──────────────┘                 └──────┬───────┘
                                                                          │
                                                          ┌───────────────┼───────────────┐
                                                          │               │               │
                                                          ▼               ▼               ▼
                                                   ┌───────────┐  ┌───────────┐  ┌──────────────┐
                                                   │  MongoDB   │  │   Redis   │  │  Socket.IO   │
                                                   │ Historique │  │   Cache   │  │  WebSocket   │
                                                   │ Port 27017 │  │ Port 6379 │  │  Port 3001   │
                                                   └───────────┘  └───────────┘  └──────┬───────┘
                                                                                        │
                                                                          ┌─────────────┼─────────────┐
                                                                          │                           │
                                                                          ▼                           ▼
                                                                   ┌─────────────┐           ┌──────────────┐
                                                                   │  PWA Usager │           │  Dashboard   │
                                                                   │  (Leaflet)  │           │  Opérateur   │
                                                                   │  Port 8000  │           │  (Vue.js)    │
                                                                   └─────────────┘           │  Port 5173   │
                                                                                             └──────────────┘
```

> **Note de cohérence** : les ports effectivement utilisés par le dépôt sont
> backend **3001**, PWA **8000** et dashboard **5173** (serveur de dev Vite).
> Ces valeurs font foi pour la suite du document et des tests.

---

## 2. PRÉREQUIS ET ENVIRONNEMENT DE DÉVELOPPEMENT

### 2.1. Configuration matérielle minimale

| Composant | Spécification minimale | Recommandé |
|---|---|---|
| Processeur | Intel Core i3 / AMD Ryzen 3 | Intel Core i5 / AMD Ryzen 5 |
| Mémoire vive | 4 Go | 8 Go |
| Stockage | 50 Go disponibles | 100 Go SSD |
| Système d'exploitation | Ubuntu 20.04 LTS | Ubuntu 22.04 LTS |
| Smartphone de test | Android 9+, 1,5 Go RAM | Android 11+, 2 Go RAM |

### 2.2. Logiciels requis et versions

| Logiciel | Version | Usage |
|---|---|---|
| Node.js | 20.x LTS | Serveur applicatif |
| npm | 10.x | Gestionnaire de paquets |
| MongoDB | 7.0 | Base de données historique |
| Redis | 7.x | Cache temps réel |
| Eclipse Mosquitto | 2.0.x | Broker MQTT |
| Android Studio | Hedgehog (2023.1) | Développement Android |
| Kotlin | 1.9.x | Langage application embarquée |
| Git | 2.x | Versionnement du code |
| Visual Studio Code | Dernière stable | Éditeur de code |

### 2.3. Structure du dépôt

```
config/
  mosquitto.conf        configuration broker MQTT (port 1883, dev)
  vehicles.json         5 véhicules, 2 lignes fictives + tracés (waypoints)
scripts/
  install.sh            installation Ubuntu 22.04 (Node, Mongo, Redis, Mosquitto, Git)
backend/                couche traitement (Node.js 20, ESM)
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
dashboard-operateur/    dashboard opérateur (Vue 3 + Vite + Leaflet + Socket.IO)
  src/App.vue, MapView.vue, VehiclePanel.vue, services/socket.js, config.js
android/                (référence) terminal embarqué Android/Kotlin — voir section 7
tests/README.md         protocoles des tests S1-S6
docs/
  design-preview.html   maquette interactive du système de design
  memoire-chapitre3.md  rédaction académique (III.5 / III.6 / III.7)
DESIGN.md               système de design (identités usager/opérateur)
```

### 2.4. Installation de l'environnement (Ubuntu 22.04 LTS) — reproduction du mémoire

Le mémoire fournit un script d'installation complet de l'environnement
(reproduit fidèlement ci-dessous, y compris les fautes) :

```bash
#!/bin/bash
# ==============================================================
# Script d'installation de l'environnement de développement
# Projet : Fleet Tracker - Suivi en temps réel
# Auteur : Koffi Junior Elie
# ==============================================================

echo "=========================================="
echo "Installation de l'environnement de développement"
echo "=========================================="

# --- Mise à jour du système ---
sudo apt update && sudo apt upgrade -y

# --- Installation de Node.js 20 LTS ---
echo "[1/6] Installation de Node.js 20 LTS..."
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
echo "Node.js version: $(node --version)"
echo "npm version: $(npm --version)"

# --- Installation de MongoDB 7.0 ---
echo "[2/6] Installation de MongoDB 7.0..."
# Import de la clé GPG de MongoDB
curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | \
  sudo gpg -o /usr/share/keyrings/mongodb-server-7.0.gpg --dearmor

# Ajout du dépôt MongoDB
echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] \
  https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" | \
  sudo tee /etc/apt/sources.list.d/mongodb-org-7.0.list

sudo apt update
sudo apt install -y mongodb-org

# Démarrage et activation au boot
sudo systemctl start mongod
sudo systemctl enable mongod
echo "MongoDB version: $(mongod --version | head -1)"

# --- Installation de Redis 7 ---
echo "[3/6] Installation de Redis..."
sudo apt install -y redis-server

# Configuration : écoute sur localhost uniquement
sudo sed -i 's/^bind .*/bind 127.0.0.1 ::1/' /etc/redis/redis.conf
sudo sed -i 's/^supervised .*/supervised systemd/' /etc/redis/redis.conf

sudo systemctl restart redis-server
sudo systemctl enable redis-server
echo "Redis version: $(redis-server --version)"

# --- Installation d'Eclipse Mosquitto ---
echo "[4/6] Installation de Mosquitto..."
sudo apt install -y mosquitto mosquitto-clients

# Configuration initiale : autoriser les connexions anonymes en développement
sudo tee /etc/mosquitto/conf.d/local.conf > /dev/null << 'EOF'
# Configuration de développement - Fleet Tracker
listener 1883 0.0.0.0
allow_anonymous true
persistence true
persistence_location /var/lib/mosquitto/
log_dest file /var/log/mosquitto/mosquitto.log
log_type all
EOF

sudo systemctl restart mosquitto
sudo systemctl enable mosquitto
echo "Mosquitto installé et configuré"

# --- Installation de Git ---
echo "[5/6] Installation de Git..."
sudo apt install -y git
git config --global init.defaultBranch main
echo "Git version: $(git --version)"

# --- Installation d'outils de test réseau ---
echo "[6/6] Installation des outils de test..."
sudo apt install -y iproute2 nethogs curl jq

echo "=========================================="
echo "Installation terminée avec succès !"
echo "=========================================="
echo ""
echo "Vérification des services :"
echo "  MongoDB   : $(sudo systemctl is-active mongod)"
echo "  Redis     : $(sudo systemctl is-active redis-server)"
echo "  Mosquitto : $(sudo systemctl is-active mosquitto)"
echo ""
echo "Prochaine étape : Initialisation du projet"
```

> **Écarts avec le dépôt réel (`scripts/install.sh`)** :
> - Le réel est **idempotent** (`set -euo pipefail`, gardes `command -v` par outil) ;
>   le script du mémoire réinstalle systématiquement.
> - Le réel utilise `${UBUNTU_CODENAME}` (détecté via `lsb_release -cs`, soit
>   `jammy`) au lieu de coder `jammy` en dur, et installe au préalable
>   `ca-certificates curl gnupg lsb-release wget software-properties-common`.
> - La config Mosquitto réelle est copiée depuis `config/mosquitto.conf` vers
>   `/etc/mosquitto/conf.d/prototype.conf` (pas de `local.conf` heredoc).
> - Le réel active les services via `systemctl enable --now mongod redis-server
>   mosquitto` ; il **n'installe pas** `nethogs`/`jq`/`iproute2` (outils de mesure
>   optionnels des tests S4).
> - Android Studio, Kotlin et VS Code (tableau 2.2) ne sont **pas** installés par
>   le script — ils relèvent du poste de développement embarqué (cf. section 7).
> - Incohérence interne du mémoire : le tableau 2.1 indique « Ubuntu 20.04 LTS »
>   en minimum alors que le script cible `jammy` (22.04 LTS). Le dépôt réel
>   retient Ubuntu 22.04 LTS.

### 2.5. Vérification de l'installation — reproduction du mémoire

```bash
# Vérifier que tous les services sont opérationnels
echo "--- Vérification MongoDB ---"
mongosh --eval "db.runCommand({ ping: 1 })"

echo "--- Vérification Redis ---"
redis-cli ping  # Doit répondre "PONG"

echo "--- Vérification Mosquitto ---"
# Terminal 1 : souscrire à un topic de test
mosquitto_sub -h localhost -t "test/hello" &
SUB_PID=$!
sleep 1

# Terminal 2 : publier un message de test
mosquitto_pub -h localhost -t "test/hello" -m "Installation OK"
sleep 1
kill $SUB_PID 2>/dev/null

echo "--- Vérification Node.js ---"
node -e "console.log('Node.js OK - version ' + process.version)"
```

> **Écarts avec la vérification réelle (dépôt, cf. §4.3)** :
> - Le réel utilise `mongosh --eval "db.runCommand({ping:1}).ok"` (attend `1`),
>   `systemctl is-active mosquitto` et le topic `prototype/install-test/$$` avec
>   `mosquitto_sub -C 1 -W 5` pour éviter un souscripteur qui reste en vie.
> - Le réel vérifie en outre `npm -v` et, après `npm install`, le démarrage du
>   backend (`cd backend && npm start`, port 3001).

---

## 3. ARCHITECTURE TECHNIQUE DÉTAILLÉE

### 3.1. Diagramme d'architecture des composants

L'architecture est organisée en quatre couches : embarquée, transmission,
traitement et présentation.

```
┌─────────────────────────────────────────────────────────────────────────────────┐
│                         ARCHITECTURE COMPLÈTE DU SYSTÈME                        │
├─────────────────────────────────────────────────────────────────────────────────┤
│                                                                                 │
│  ┌─── COUCHE EMBARQUÉE ───────────────────────────────────────────────────┐     │
│  │                                                                        │     │
│  │  ┌──────────────────┐  ┌──────────────────┐  ┌────────────────────┐   │     │
│  │  │  GPS Provider    │  │  MQTT Client     │  │  SQLite Buffer     │   │     │
│  │  │  (FusedLocation) │  │  (Eclipse Paho)  │  │  (Store & Forward) │   │     │
│  │  │                  │  │                  │  │                    │   │     │
│  │  │  Collecte 30s    │──│  Publish QoS 1   │──│  positions_pending │   │     │
│  │  │  WGS84           │  │  Auto-reconnect  │  │  synced: bool      │   │     │
│  │  └──────────────────┘  └────────┬─────────┘  └────────────────────┘   │     │
│  │                                 │                                      │     │
│  └─────────────────────────────────┼──────────────────────────────────────┘     │
│                                    │ MQTT (port 1883)                           │
│                                    │ Topic: transport/{vehicleId}/position      │
│                                    ▼                                            │
│  ┌─── COUCHE DE TRANSMISSION ──────────────────────────────────────────────┐    │
│  │                                                                         │    │
│  │  ┌──────────────────────────────────────────────────────────────────┐   │    │
│  │  │                    Eclipse Mosquitto 2.0                         │   │    │
│  │  │                                                                  │   │    │
│  │  │  • Listener : port 1883 (dev) / port 8883 TLS (prod)           │   │    │
│  │  │  • QoS 0, 1, 2 supportés                                       │   │    │
│  │  │  • Persistance des messages activée                             │   │    │
│  │  │  • Logging complet pour le débogage                             │   │    │
│  │  │                                                                  │   │    │
│  │  └──────────────────────────────────────────────────────────────────┘   │    │
│  │                                                                         │    │
│  └─────────────────────────────────┬───────────────────────────────────────┘    │
│                                    │ MQTT Subscribe                             │
│                                    │ Topic: transport/+/position                │
│                                    ▼                                            │
│  ┌─── COUCHE DE TRAITEMENT ────────────────────────────────────────────────┐    │
│  │                                                                         │    │
│  │  ┌──────────────────────────────────────────────────────────────────┐   │    │
│  │  │                     Node.js Server (port 3001)                   │   │    │
│  │  │                                                                  │   │    │
│  │  │  ┌─────────────┐  ┌─────────────┐  ┌────────────────────────┐  │   │    │
│  │  │  │ MQTT        │  │ Validator   │  │ API REST               │  │   │    │
│  │  │  │ Subscriber  │──│ & Dedup     │──│ GET /api/positions     │  │   │    │
│  │  │  │             │  │             │  │ GET /api/positions/:id │  │   │    │
│  │  │  └─────────────┘  └──────┬──────┘  │ GET /api/vehicles      │  │   │    │
│  │  │                          │         │ GET /api/alerts         │  │   │    │
│  │  │                ┌─────────┼─────┐   └────────────────────────┘  │   │    │
│  │  │                ▼               ▼                                │   │    │
│  │  │  ┌──────────────────┐  ┌──────────────┐  ┌────────────────┐   │   │    │
│  │  │  │  MongoDB 7.0     │  │  Redis 7.x   │  │  Socket.IO     │   │   │    │
│  │  │  │  (Historique)    │  │  (Cache)     │  │  (WebSocket)   │   │   │    │
│  │  │  │                  │  │              │  │                │   │   │    │
│  │  │  │  • positions     │  │  last:*      │  │  Events:       │   │   │    │
│  │  │  │  • (véhicules,   │  │  TTL: 12 h   │  │  position:update│   │   │    │
│  │  │  │    lignes :      │  │              │  │  system:status  │   │   │    │
│  │  │  │    config JSON)  │  │              │  │                │   │   │    │
│  │  │  └──────────────────┘  └──────────────┘  └────────┬───────┘   │   │    │
│  │  │                                                    │           │   │    │
│  │  └────────────────────────────────────────────────────┼───────────┘   │    │
│  │                                                       │               │    │
│  └───────────────────────────────────────────────────────┼───────────────┘    │
│                                                          │ WebSocket          │
│                                          ┌───────────────┼──────────────┐     │
│                                          │                              │     │
│  ┌─── COUCHE DE PRÉSENTATION ────────────┼──────────────────────────────┼──┐  │
│  │                                       ▼                              ▼  │  │
│  │  ┌──────────────────────────────┐  ┌──────────────────────────────┐  │  │
│  │  │      PWA Usager (port 8000)  │  │  Tableau de Bord (port 5173)│  │  │
│  │  │                              │  │                              │  │  │
│  │  │  • HTML5 / CSS3 / JS Vanilla │  │  • Vue.js 3                  │  │  │
│  │  │  • Leaflet 1.9 + OSM         │  │  • Leaflet 1.9 + OSM         │  │  │
│  │  │  • Service Worker (cache)    │  │  • Socket.IO Client          │  │  │
│  │  │  • Socket.IO Client          │  │  • Panneau de supervision    │  │  │
│  │  │  • Mode hors ligne partiel   │  │  • Historique des trajets    │  │  │
│  │  │                              │  │  • Système d'alertes (futur) │  │  │
│  │  └──────────────────────────────┘  └──────────────────────────────┘  │  │
│  │                                                                      │  │
│  └──────────────────────────────────────────────────────────────────────┘  │
│                                                                            │
└────────────────────────────────────────────────────────────────────────────┘
```

> **Note de cohérence** : par rapport au schéma cible du mémoire, le prototype
> implémente effectivement : le subscriber MQTT, la validation/dédoublonnage,
> l'API REST (`/api/vehicles`, `/api/vehicles/positions`, `/api/vehicles/:id/*`,
> `/api/system/status`, `/api/health`), MongoDB (`positions` uniquement, les
> métadonnées véhicules/lignes étant chargées depuis `config/vehicles.json`),
> Redis (clés `vehicle:last:{vehicleId}`, TTL 12 h) et Socket.IO
> (`position:update`, `system:status`). Les collections `vehicles`/`lines`/
> `alerts` de MongoDB, les endpoints `/api/alerts` et le topic
> `transport/alerts/new` constituent des **extensions** non encore implémentées
> dans le prototype.

### 3.2. Modèle de données

**MongoDB — collection `positions`** (implémentée) :

```
{  _id: ObjectId,
   vehicleId: String,
   location: { type: "Point", coordinates: [lng, lat] },   // GeoJSON
   speed: Number,          // km/h
   synced: Boolean,        // store-and-forward ?
   timestamp: Date,        // horodatage de la mesure (ISO 8601)
   receivedAt: Date        // horodatage de réception serveur
}
Index : { vehicleId: 1, timestamp: -1 }
Index : { location: "2dsphere" }
```

> Les collections `vehicles` (immatriculation, conducteur, statut) et `lines`
> (arrêts, tracé) du modèle cible ne sont **pas** persistées en base : elles
> sont remplacées par le fichier de configuration `config/vehicles.json`
> (5 véhicules, 2 lignes fictives avec waypoints). La collection `alerts`
> (alertes de retard / perte de signal / anomalie de vitesse) est prévue dans
> le modèle cible mais non implémentée.

**Redis — clés de cache** (implémentée) :

```
vehicle:last:{vehicleId}  →  JSON (dernière position, TTL 43 200 s = 12 h)
```

> Le modèle cible (`lastPosition:*`, `vehicleStatus:*`, `activeVehicles`) est
> réduit dans le prototype à la clé unique `vehicle:last:{vehicleId}` qui
> suffit au temps réel (dernière position + dédoublonnage par timestamp).

**SQLite — embarqué Android** (`positions_pending`, implémentée) :

```
┌────────────┬───────────┬─────────┬─────────┬──────────┬───────────┬───────┐
│ id (PK)    │ vehicleId │ lat     │ lng     │ speed    │ timestamp │ synced│
│ INTEGER    │ TEXT      │ REAL    │ REAL    │ REAL     │ TEXT      │ INTEGER│
└────────────┴───────────┴─────────┴─────────┴──────────┴───────────┴───────┘
```

### 3.3. Protocole de communication MQTT : structure des topics

Topics implémentés dans le prototype :

```
transport/
└── {vehicleId}/
    └── position        # Position GPS du véhicule (QoS 1, véhicule → serveur)
```

Topics du modèle cible, réservés pour extensions :

```
transport/{vehicleId}/status     # Statut du véhicule (QoS 1)        [extension]
transport/{vehicleId}/command    # Commandes vers le véhicule (QoS 1) [extension]
transport/alerts/new             # Nouvelles alertes (QoS 1)          [extension]
system/heartbeat                 # Battement de cœur du serveur (QoS 0)[extension]
```

### 3.4. Format des messages MQTT

Message de position implémenté (`transport/{vehicleId}/position`) :

```json
{
  "vehicleId": "V1",
  "latitude": 5.3484,
  "longitude": -4.0167,
  "timestamp": "2025-01-15T08:32:00.000Z",
  "speed": 28.5,
  "synced": false
}
```

Champs optionnels acceptés par le serveur : `sentAt` (horodatage d'émission,
utilisé pour la mesure de latence `latencyMs`).

> Les champs `lineId`, `heading`, `accuracy`, `batteryLevel` et `networkType`
> du message cible du mémoire ne sont pas émis par le simulateur ni requis par
> la validation (section 6.3). Ils peuvent être ajoutés sans rupture : la
> validation ignore les champs inconnus.

---

## 4. PHASE 1 — INFRASTRUCTURE ET CONFIGURATION DE BASE

### 4.1. Initialisation du projet

La structure du dépôt est décrite en section 2.3. La racine du projet contient
un fichier `.gitignore` (dépôt réel) :

```gitignore
node_modules/
dist/
.env
*.log
.DS_Store
android/.gradle/
android/build/
android/app/build/
```

Initialisation du contrôle de version (à effectuer si le dépôt n'est pas déjà
versionné) :

```bash
git init
git add .
git commit -m "Initial project structure"
```

> **Note de cohérence** : le mémoire cible une arborescence
> `fleet-tracker/{server,pwa,dashboard,...}`. Le dépôt effectif utilise
> `backend/`, `pwa-usager/`, `dashboard-operateur/` — la structure réelle
> (section 2.3) fait foi.

### 4.2. Installation de l'environnement (Ubuntu 22.04)

Un script idempotent installe et vérifie l'ensemble de l'environnement :

```bash
sudo bash scripts/install.sh
```

Le script (extraits significatifs) :

```bash
# Node.js 20.x via NodeSource
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs

# MongoDB 7.0
curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | \
  gpg --dearmor -o /usr/share/keyrings/mongodb-server-7.0.gpg
echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] \
  https://repo.mongodb.org/apt/ubuntu ${UBUNTU_CODENAME}/mongodb-org/7.0 multiverse" \
  > /etc/apt/sources.list.d/mongodb-org-7.0.list
apt-get install -y mongodb-org

# Redis, Mosquitto, Git
apt-get install -y redis-server mosquitto mosquitto-clients git

# Configuration Mosquitto (dev)
cp config/mosquitto.conf /etc/mosquitto/conf.d/prototype.conf

# Démarrage des services
systemctl enable --now mongod redis-server mosquitto
```

### 4.3. Vérifications post-installation

```bash
node -v                     # v20.x
mongosh --eval "db.runCommand({ping:1}).ok"     # 1
redis-cli ping              # PONG
systemctl is-active mosquitto                   # active (port 1883)
mosquitto_sub -t test -C 1 -q 1 & mosquitto_pub -t test -m pong -q 1   # OK
```

### 4.4. Configuration du backend

```bash
cd backend
npm install
cp .env.example .env
```

`.env` :

```env
PORT=3001
MQTT_URL=mqtt://localhost:1883
MONGODB_URI=mongodb://127.0.0.1:27017
MONGODB_DB=prototype_transport
REDIS_URL=redis://127.0.0.1:6379
SOCKET_CORS_ORIGIN=true
```

### 4.5. Configuration de MongoDB : initialisation de la base

Dans le prototype effectif, la base n'est **pas** initialisée par un script
dédié : les index sont créés au démarrage du serveur (`backend/db/mongo.js`) et
les données de référence (lignes, véhicules) sont chargées depuis
`config/vehicles.json`.

```js
// backend/db/mongo.js
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const dbName = process.env.MONGODB_DB || 'prototype_transport';

export async function connectMongo() {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(dbName);

  // Index composite (historique d'un véhicule, tri chronologique)
  await db.collection('positions').createIndex({ vehicleId: 1, timestamp: -1 });
  // Index géospatial
  await db.collection('positions').createIndex({ location: '2dsphere' });

  return db;
}
```

Données de référence (`config/vehicles.json`) : 2 lignes fictives (L1
« Centre-Ville », L2 « Aéroport ») et 5 véhicules V1–V5.

> **Le script `init-database.js` du mémoire** (création des collections
> `positions`, `vehicles`, `lines`, `alerts` avec validation de schéma
> `$jsonSchema`, index et insertion des données de référence Abidjan
> — lignes L12/L25, véhicules BUS-001 à BUS-005) décrit la **cible** d'une base
> administrée. Il n'est pas exécuté dans le prototype : la collection
> `positions` est créée à la première écriture et les métadonnées restent dans
> `config/vehicles.json`. Les collections `vehicles`/`lines`/`alerts` et la
> base `fleettracking` sont des **extensions** (voir section 3.2).

---

## 5. PHASE 2 — COUCHE DE TRANSMISSION (BROKER MQTT)

### 5.1. Configuration de Mosquitto (`config/mosquitto.conf`)

Configuration effective du prototype (déposée dans
`/etc/mosquitto/conf.d/prototype.conf` par `scripts/install.sh`) :

```ini
# Config Mosquitto - Prototype de suivi temps réel
# Copier dans /etc/mosquitto/conf.d/prototype.conf (script scripts/install.sh)

listener 1883 0.0.0.0
allow_anonymous true
protocol mqtt

# Persistance des messages non transmis (QoS 1, cleanSession=false)
persistence true
persistence_location /var/lib/mosquitto/

# Files d'attente par client
max_queued_messages 1000
max_inflight_messages 20

# Journaux
log_dest file /var/log/mosquitto/mosquitto.log
log_type all

# Sécurité : désactiver l'anonymat + mots de passe en production
# allow_anonymous false
# password_file /etc/mosquitto/passwd
```

> **Écarts avec la configuration cible du mémoire** (fichier
> `fleet-tracker.conf`) : le prototype n'active ni le listener WebSocket
> (port 9001) ni `message_size_limit`, `max_connections`,
> `autosave_interval` ou `log_timestamp_format`. Le listener WebSocket 9001
> est inutile ici car les clients web passent par Socket.IO (HTTP/WS sur le
> backend) et non par MQTT. Ces paramètres sont des **extensions**
> compatibles avec la configuration actuelle.

### 5.2. Topics et QoS

| Topic | QoS | Sens |
|---|---|---|
| `transport/{vehicleId}/position` | 1 | véhicule → serveur |
| `transport/+/position` | 1 (abonnement serveur) | — |

Le QoS 1 garantit **au moins une fois** : le message est livré même en cas de
coupure réseau, d'où la nécessité d'un dédoublonnage côté serveur (section 6.4).

### 5.3. Script de vérification du broker

Le script d'installation intègre un test pub/sub réel
(`scripts/install.sh`) :

```bash
echo -n "Test MQTT    : "
TMP_TOPIC="prototype/install-test/$$"
mosquitto_sub -t "$TMP_TOPIC" -C 1 -W 5 -o -q 1 &
SUBPID=$!
sleep 1
mosquitto_pub -t "$TMP_TOPIC" -m "pong" -q 1 >/dev/null 2>&1
if wait "$SUBPID" 2>/dev/null; then
  echo "OK (pub/sub fonctionnel)"
else
  echo "ECHEC - test pub/sub"
fi
```

Vérifications manuelles complémentaires :

```bash
systemctl is-active mosquitto                 # active (port 1883)
mosquitto_sub -h localhost -t "test/fleet-tracker" -C 1 &
mosquitto_pub -h localhost -t "test/fleet-tracker" -m '{"test": true}' -q 1
# Simuler un message de position sur un topic réel
mosquitto_pub -h localhost -t "transport/V1/position" \
  -m '{"vehicleId":"V1","latitude":5.3484,"longitude":-4.0167,"speed":28.5,
       "timestamp":"2026-07-31T10:00:00.000Z","synced":false}' -q 1
```

> **Note de cohérence** : le script `test-mqtt-broker.sh` du mémoire utilise
> les identifiants cibles `BUS-001` / `L12`. Les identifiants effectifs sont
> `V1`–`V5` et les lignes `L1`/`L2` (section 4.5) ; les tests doivent employer
> ces valeurs pour être reconnus par le serveur.

---

## 6. PHASE 3 — COUCHE DE TRAITEMENT (SERVEUR APPLICATIF)

### 6.1. Initialisation du projet Node.js

Le serveur vit dans `backend/` (ESM). Dépendances réelles du prototype
(`backend/package.json`) :

```bash
cd backend
npm init -y

# Dépendances
npm install express                    # Serveur HTTP et API REST
npm install mqtt                       # Client MQTT pour Node.js
npm install mongodb                    # Pilote MongoDB officiel (pas d'ODM)
npm install ioredis                    # Client Redis
npm install socket.io                  # WebSocket pour le temps réel
npm install socket.io-client           # Client Socket.IO (outil de mesure)
npm install cors                       # Gestion des CORS
npm install dotenv                     # Variables d'environnement
```

> **Écarts avec la cible du mémoire** : le prototype n'utilise ni `mongoose`
> (le pilote `mongodb` natif est suffisant), ni `redis` (remplacé par
> `ioredis`), ni `morgan`/`winston` (journalisation console native), ni
> `nodemon` (le script `dev` utilise `node --watch`). Ces choix réduisent
> l'empreinte et le nombre de couches.

### 6.2. Configuration des variables d'environnement

Fichier réel `backend/.env.example` (copié en `.env`) :

```env
# Serveur
PORT=3001

# MongoDB
MONGODB_URI=mongodb://127.0.0.1:27017
MONGODB_DB=prototype_transport

# Redis
REDIS_URL=redis://127.0.0.1:6379

# MQTT
MQTT_URL=mqtt://localhost:1883

# Sécurité
SOCKET_CORS_ORIGIN=true
```

> **Écarts avec la cible du mémoire** : les noms de variables diffèrent
> (`MONGO_URI`/`fleettracking` → `MONGODB_URI`/`prototype_transport` ;
> `MQTT_BROKER_URL` → `MQTT_URL` ; `CORS_ORIGIN` → `SOCKET_CORS_ORIGIN`).
> Les seuils de supervision cibles (`SIGNAL_LOST_THRESHOLD_MS` 5 min,
> `DELAY_WARNING_THRESHOLD_MS` 10 min) ne sont pas des variables : les seuils
> effectifs sont codés (45 s / 180 s, sections 6.3.7 et 11.2) et les fréquences
> de collecte sont propres à chaque émetteur (30 s côté Android, paramétrables
> côté simulateur).

### 6.3. Code source du serveur

#### 6.3.1. Point d'entrée principal (`backend/server.js`)

```js
import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { connectMongo } from './db/mongo.js';
import { createRedis } from './db/redis.js';
import { setupSocket } from './socket/events.js';
import { createApiRouter } from './api/routes.js';
import { startMqttSubscriber } from './mqtt/subscriber.js';
import { vehicleConfig } from './config/index.js';

const log = (msg) => console.log(new Date().toISOString(), msg);

const app = express();
app.use(cors({ origin: process.env.SOCKET_CORS_ORIGIN || true }));
app.use(express.json());

const server = http.createServer(app);
const io = setupSocket(server, { log });

const redis = createRedis();
const db = await connectMongo();
log('[mongo] connecté');

const brokerState = { connected: false, connectedAt: null };
app.use(createApiRouter({ db, redis, config: vehicleConfig, brokerState, log }));

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => log(`[http] API + Socket.IO sur :${PORT}`));

const subscriber = startMqttSubscriber({ io, db, redis, brokerState, log });

// Supervision périodique : état + compteurs par véhicule (toutes les 30 s)
setInterval(async () => {
  const vehicles = [];
  for (const v of vehicleConfig.vehicles) {
    const raw = await redis.get(`vehicle:last:${v.id}`);
    if (!raw) { vehicles.push({ id: v.id, line: v.line, last: null, status: 'jamais' }); continue; }
    const last = JSON.parse(raw);
    vehicles.push({ id: v.id, line: v.line, last, status: statusOf(last.receivedAt) });
  }
  const counts = vehicles.reduce((acc, v) => {
    if (v.status === 'normal') acc.online++;
    else if (v.status === 'retard') acc.delayed++;
    else if (v.status === 'coupure') acc.cut++;
    return acc;
  }, { total: vehicles.length, online: 0, delayed: 0, cut: 0 });
  io.emit('system:status', {
    ts: new Date().toISOString(),
    broker: brokerState.connected,
    counts,
    vehicles,
    stats: subscriber.stats,
  });
}, 30_000);
```

Arrêt propre (`SIGINT`/`SIGTERM`) : déconnexion du client MQTT puis fermeture
du serveur HTTP.

#### 6.3.2. Connexion MongoDB (`backend/db/mongo.js`)

```js
import { MongoClient } from 'mongodb';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const dbName = process.env.MONGODB_DB || 'prototype_transport';

let client;

export async function connectMongo() {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(dbName);

  await db.collection('positions').createIndex({ vehicleId: 1, timestamp: -1 });
  await db.collection('positions').createIndex({ location: '2dsphere' });

  return db;
}
```

> **Écart cible du mémoire** : connexion directe au pilote `mongodb` sans
> couche `mongoose` (pas de modèle `Position`/`Vehicle`/`Line`/`Alert`, pas
> d'index TTL 30 jours). La validation de schéma `$jsonSchema` de la Phase 1
> (section 4.5) reste une extension.

#### 6.3.3. Connexion Redis (`backend/db/redis.js`)

```js
import Redis from 'ioredis';

export function createRedis() {
  const redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
    maxRetriesPerRequest: 2,
  });
  redis.on('error', (err) =>
    console.error(new Date().toISOString(), '[redis]', err.message));
  return redis;
}
```

> **Écart cible du mémoire** : client `ioredis` (au lieu de `node-redis`
> `createClient`) et journalisation console (au lieu de `winston`).

#### 6.3.4. Journalisation

Le prototype n'utilise pas `winston`/`morgan` : une fonction `log(msg)` écrit
des lignes horodatées (`[YYYY-MM-DDTHH:mm:ss.sssZ] message`) dans la console.
Cette simplification est suffisante pour un prototype ; le logger `winston`
avec rotation (`error.log` 5 Mo × 5, `combined.log` 10 Mo × 10) du mémoire est
une **extension** recommandée avant passage en production.

#### 6.3.5. Modèle de données (`backend/models/position.js`)

Conversion GeoJSON (MongoDB) ↔ format API :

```js
export function toGeoJson(pos) {
  const doc = {
    vehicleId: pos.vehicleId,
    location: { type: 'Point', coordinates: [pos.longitude, pos.latitude] },
    speed: pos.speed ?? 0,
    synced: pos.synced ?? false,
    timestamp: pos.timestamp,
    receivedAt: new Date(),
  };
  if (pos.sentAt !== undefined && pos.sentAt !== null) doc.sentAt = pos.sentAt;
  return doc;
}

export function toApiPosition(doc) {
  const out = {
    vehicleId: doc.vehicleId,
    latitude: doc.location.coordinates[1],
    longitude: doc.location.coordinates[0],
    speed: doc.speed ?? 0,
    synced: doc.synced ?? false,
    timestamp: doc.timestamp,
    receivedAt: doc.receivedAt,
  };
  if (doc.sentAt !== undefined && doc.sentAt !== null) out.sentAt = doc.sentAt;
  return out;
}
```

> **Écart cible du mémoire** : pas de champ `lineId`, `heading`, `accuracy`,
> `batteryLevel` ni `networkType` (champs optionnels ignorés à la réception,
> section 3.4). Pas de schéma Mongoose.

#### 6.3.6. Service de souscription MQTT (`backend/mqtt/subscriber.js`)

```js
export function startMqttSubscriber({ io, db, redis, brokerState, log }) {
  const url = process.env.MQTT_URL || 'mqtt://localhost:1883';

  const client = mqtt.connect(url, {
    clientId: 'prototype-backend-sub',
    clean: false,          // reprise de session après reconnexion
    keepalive: 60,
    reconnectPeriod: 10000,
    protocolVersion: 4,
  });

  const positions = db.collection('positions');
  const stats = { received: 0, accepted: 0, rejected: 0, duplicates: 0, lastActivity: null };

  client.on('connect', async () => {
    brokerState.connected = true;
    brokerState.connectedAt = new Date();
    await client.subscribe('transport/+/position', { qos: 1 });
  });

  client.on('message', async (topic, payload) => {
    stats.received++;
    let raw;
    try { raw = JSON.parse(payload.toString()); } catch { stats.rejected++; return; }

    const { ok, errors, value } = validatePosition(raw);
    if (!ok) { stats.rejected++; return; }

    const { vehicleId } = value;
    const lastRaw = await redis.get(`vehicle:last:${vehicleId}`);
    const lastTs = lastRaw ? new Date(JSON.parse(lastRaw).timestamp).getTime() : 0;
    const ts = value.timestamp.getTime();

    // Dédoublonnage strict (retransmission QoS 1)
    if (lastTs && lastTs === ts) { stats.duplicates++; return; }

    stats.accepted++;
    stats.lastActivity = new Date();
    const doc = toGeoJson(value);
    await positions.insertOne(doc);                 // archive MongoDB

    const isNewer = !lastTs || ts > lastTs;
    if (isNewer) {
      await redis.set(`vehicle:last:${vehicleId}`,
        JSON.stringify(toApiPosition(doc)), 'EX', 43200);   // cache 12 h
      io.emit('position:update', enriched);                 // temps réel
    }
  });

  return { client, stats };
}
```

Le traitement suit le pipeline : réception → validation → dédoublonnage →
archivage (MongoDB) → mise à jour du cache (Redis) → diffusion (Socket.IO).

Le module de validation (`backend/utils/validate.js`) applique des contrôles
systématiques avant toute persistance :

```js
export function validatePosition(msg) {
  const errors = [];
  const MAX_FUTURE_SKEW_MS = 60_000;

  if (!msg || typeof msg !== 'object' || Array.isArray(msg))
    return { ok: false, errors: ['Message non objet'] };
  if (typeof msg.vehicleId !== 'string' || !msg.vehicleId.trim())
    errors.push('vehicleId manquant');
  if (typeof msg.latitude !== 'number' || msg.latitude < -90 || msg.latitude > 90)
    errors.push('latitude invalide');
  if (typeof msg.longitude !== 'number' || msg.longitude < -180 || msg.longitude > 180)
    errors.push('longitude invalide');
  const ts = new Date(msg.timestamp);
  if (isNaN(ts.getTime())) errors.push('timestamp invalide');
  if (ts.getTime() - Date.now() > MAX_FUTURE_SKEW_MS)
    errors.push('timestamp dans le futur (horloge incohérente)');
  if (msg.speed !== undefined && (typeof msg.speed !== 'number' || msg.speed < 0))
    errors.push('speed invalide');
  if (Number(msg.latitude) === 0 && Number(msg.longitude) === 0)
    errors.push('coordonnées 0,0 (GPS non fixé)');
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { ...msg, timestamp: ts } };
}
```

> **Contrôle de continuité (II.3.3)** : en complément de la validation, le
> subscriber rejette tout message dont le timestamp est **antérieur à la
> dernière position connue** du véhicule (`stats.reordered`). Le flush
> store-and-forward reste chronologique (monotone) : il n'est pas affecté.

> **Écart avec la cible du mémoire** : la validation cible impose en plus une
> tolérance d'horodatage (± 5 min) et une borne géographique (zone d'Abidjan
> élargie 4.5–6.5 / −5.5…−3.0). Le prototype n'applique que la tolérance
> « futur » (60 s) ; la zone de service est définie par les waypoints de
> `config/vehicles.json` et le rejet des coordonnées `(0,0)` (GPS non fixé).

> **Écarts avec la cible du mémoire** : souscription au seul topic
> `transport/+/position` (pas de `transport/+/status`), client non
> « clean » (`clean: false`) pour la reprise de session, dédoublonnage par
> comparaison de timestamp (pas d'index unique `vehicleId+timestamp`), pas de
> routeur de topic, pas de statut véhicule dans Redis (`vehicleStatus:*`) ni
> d'ensemble `activeVehicles`.

#### 6.3.7. Supervision de la flotte

Le prototype n'a pas de `SupervisionService` dédié : la supervision est
réalisée par le `setInterval` du `server.js` (30 s), qui calcule l'état de
chaque véhicule à partir de la fraîcheur de sa dernière position en Redis et
émet `system:status`.

```js
const STATUS_AGE = { normal: 45_000, delayed: 180_000 };
function statusOf(ts) {
  const age = Date.now() - new Date(ts).getTime();
  if (age <= STATUS_AGE.normal) return 'normal';
  if (age <= STATUS_AGE.delayed) return 'retard';
  return 'coupure';
}
```

- 🟢 **normal** : position reçue depuis < 45 s
- 🟠 **retard modéré** : 45 s - 3 min
- 🔴 **coupure** : > 3 min

> Le service de supervision cible du mémoire (détection `signal_lost` /
> `speed_anomaly`, création d'alertes MongoDB, événement `alert`) est une
> **extension** : le prototype expose l'état via `system:status` et `/api/system/status`
> sans persister d'alertes.

#### 6.3.8. Routes API REST (`backend/api/routes.js`)

| Route | Description |
|---|---|
| `GET /api/vehicles` | Métadonnées (lignes + véhicules) |
| `GET /api/vehicles/positions` | Dernière position de chaque véhicule |
| `GET /api/vehicles/:id/position` | Dernière position d'un véhicule |
| `GET /api/vehicles/:id/history?limit=50` | Historique (GeoJSON) |
| `GET /api/system/status` | État broker + compteurs par véhicule |
| `GET /api/health` | Healthcheck |

```js
router.get('/api/system/status', async (_req, res) => {
  const vehicles = [];
  for (const v of config.vehicles) {
    const last = await getLast(v.id);   // Redis : vehicle:last:{id}
    vehicles.push({
      id: v.id, line: v.line, label: v.label,
      last,
      status: last ? statusOf(last.receivedAt) : 'jamais',
    });
  }
  const counts = vehicles.reduce((acc, v) => {
    acc[v.status] = (acc[v.status] || 0) + 1;
    return acc;
  }, {});
  res.json({ broker: brokerState.connected, ts: new Date().toISOString(), counts, vehicles });
});
```

> **Écarts avec la cible du mémoire** : routes sous `/api/vehicles/positions`
> (au lieu de `/api/positions`), pas de routes `/api/lines` ni `/api/alerts`
> (extensions), lecture uniquement depuis le cache Redis sans repli MongoDB
> pour `/api/vehicles/:id/position`.

**Socket.IO (`backend/socket/events.js`).** Événements émis par le serveur :

| Événement | Contenu |
|---|---|
| `position:update` | Position enrichie (véhicule + ligne + `latencyMs`) |
| `system:status` | État broker, compteurs, statistiques du subscriber |

```js
export function setupSocket(httpServer, { log } = {}) {
  const io = new Server(httpServer, {
    cors: { origin: process.env.SOCKET_CORS_ORIGIN || true },
    pingInterval: 25000,
    pingTimeout: 20000,
  });
  io.on('connection', (socket) => {
    log?.(`[socket] client connecté : ${socket.id}`);
  });
  return io;
}
```

> **Écart avec la cible du mémoire** : les événements cibles `positionUpdate`
> (camelCase), `vehicleStatus` et `alert` sont remplacés par `position:update`
> et `system:status`.

### 6.4. Démarrage du serveur

Scripts réels (`backend/package.json`) :

```json
{
  "scripts": {
    "start": "node server.js",
    "dev": "node --watch server.js",
    "simulate": "node tools/simulate.js",
    "latency": "node tools/latency-check.js"
  }
}
```

```bash
cd backend
npm run dev          # mode développement (rechargement automatique)
# ou
npm start            # mode production
```

---

## 7. PHASE 4 — COUCHE EMBARQUÉE (APPLICATION ANDROID)

L'application Android constitue le terminal embarqué du dispositif. Elle
assure trois fonctions : la collecte des positions GPS, leur mise en tampon
locale et leur transmission vers le broker MQTT. La référence du dépôt est
`android/README.md` ; cette section en est la version détaillée (mémoire,
§ 7.1-7.4), prête à être compilée dans Android Studio.

### 7.1. Structure du module

Arborescence cible (paquet applicatif `com.fleettracker`) :

```text
android/
└── app/
    └── src/
        └── main/
            ├── java/com/fleettracker/
            │   ├── Constants.kt                      # constantes broker/topic
            │   ├── data/
            │   │   ├── PositionPayload.kt            # DTO JSON publié
            │   │   ├── PendingPosition.kt            # entité Room (buffer)
            │   │   ├── PositionDao.kt                # requêtes SQLite
            │   │   └── AppDatabase.kt                # base Room
            │   ├── network/NetworkUtils.kt           # test de connectivité
            │   ├── mqtt/MqttService.kt               # client Paho (service)
            │   ├── sync/SyncService.kt               # flush store-and-forward
            │   ├── location/LocationTrackingService.kt  # GPS (foreground)
            │   └── MainActivity.kt                   # permissions + démarrage
            └── AndroidManifest.xml
```

> **Écart (paquet)** : le mémoire fixe `com.fleettracker` ; la référence du
> dépôt laisse le paquet libre. La structure réelle simplifiée (`MainActivity`,
> `GpsCollector`, `LocalDatabase`, `MqttClient`, `SyncService`) est décrite
> dans `android/README.md`.

### 7.2. Dépendances Gradle (`android/app/build.gradle.kts`)

```kotlin
android {
  compileSdk = 34

  defaultConfig {
    applicationId = "com.fleettracker"
    minSdk = 24
    targetSdk = 34
    versionCode = 1
    versionName = "1.0"

    // Injectés via BuildConfig : identifiant véhicule, ligne, broker, intervalle
    buildConfigField("String", "VEHICLE_ID", "\"V1\"")
    buildConfigField("String", "LINE_ID", "\"L1\"")
    buildConfigField("String", "BROKER_HOST", "\"192.168.1.10\"")
    buildConfigField("int", "COLLECT_INTERVAL_MS", "30000")
  }

  flavorDimensions += "vehicle"
  productFlavors {
    create("bus001") { dimension = "vehicle" }
    create("bus002") { dimension = "vehicle" }
    create("bus003") { dimension = "vehicle" }
    create("bus004") { dimension = "vehicle" }
    create("bus005") { dimension = "vehicle" }
  }
}

dependencies {
  implementation("androidx.room:room-runtime:2.6.1")   // buffer local
  implementation("org.eclipse.paho:org.eclipse.paho.client.mqttv3:1.2.5")
  implementation("org.eclipse.paho:org.eclipse.paho.android.service:1.1.1")
  implementation("com.google.android.gms:play-services-location:21.0.1")
  // + androidx.work:work-runtime-ktx:2.9.0 (tâche périodique alternative au service)
}
```

> **Écart (SDK)** : le mémoire cible `minSdk 24` / `targetSdk 34` ; la
> référence `android/README.md` indique `minSdk 26` (cible Android 12).
> `targetSdk 34` est retenu pour les règles actuelles d'arrière-plan.

> **Écart (identifiants)** : les flavors du mémoire (`bus001`…`bus005`) ne
> correspondent pas aux identifiants réels du backend (`V1`–`V5`, lignes
> `L1`/`L2`). La valeur effective est injectée par `BuildConfig.VEHICLE_ID`
> / `LINE_ID` afin de publier sur `transport/V1/position`, etc.

### 7.3. Manifest Android (`AndroidManifest.xml`)

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />
<uses-permission android:name="android.permission.ACCESS_BACKGROUND_LOCATION" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />

<application>
  <service android:name=".location.LocationTrackingService"
           android:foregroundServiceType="location" />
  <service android:name=".mqtt.MqttService" />
</application>
```

La collecte en arrière-plan requiert `ACCESS_BACKGROUND_LOCATION` (demande
séparée à l'exécution sur Android 10+) et un **Foreground Service** de type
`location` (notification permanente sur Android 13+).

### 7.4. Code source

**Constantes — `Constants.kt`**

```kotlin
object Constants {
  const val TOPIC_PREFIX = "transport"
  const val BROKER_PORT = 1883
  const val KEEP_ALIVE_S = 60
  const val CONNECT_TIMEOUT_S = 10
  const val RECONNECT_DELAY_MS = 10_000L
  const val COLLECT_INTERVAL_MS = 30_000L

  fun topicOf(vehicleId: String) = "$TOPIC_PREFIX/$vehicleId/position"
}
```

**DTO — `data/PositionPayload.kt`**

```kotlin
data class PositionPayload(
  val vehicleId: String,
  val latitude: Double,
  val longitude: Double,
  val timestamp: String,   // ISO 8601 UTC
  val speed: Double,
  val synced: Boolean = false
) {
  fun toJson(): String = JSONObject().apply {
    put("vehicleId", vehicleId)
    put("latitude", latitude)
    put("longitude", longitude)
    put("timestamp", timestamp)
    put("speed", speed)
    put("synced", synced)
  }.toString()
}
```

> **Écart (extensions)** : les champs `heading`, `accuracy`, `batteryLevel` et
> `networkType` évoqués dans certains brouillons sont des **extensions** non
> implémentées — la validation serveur ignore les champs inconnus
> (section 6.3).

**Entité Room — `data/PendingPosition.kt`**

```kotlin
@Entity(tableName = "positions_pending")
data class PendingPosition(
  @PrimaryKey(autoGenerate = true) val id: Long = 0,
  val vehicleId: String,
  val latitude: Double,
  val longitude: Double,
  val timestamp: String,
  val speed: Double,
  val synced: Boolean = false
)
```

**DAO — `data/PositionDao.kt`**

```kotlin
@Dao
interface PositionDao {
  @Insert suspend fun insert(p: PendingPosition): Long

  @Query("SELECT * FROM positions_pending WHERE synced = 0 ORDER BY timestamp ASC")
  suspend fun pending(): List<PendingPosition>

  @Query("UPDATE positions_pending SET synced = 1 WHERE id = :id")
  suspend fun markSynced(id: Long)

  @Query("DELETE FROM positions_pending WHERE synced = 1")
  suspend fun purgeSynced()
}
```

**Base — `data/AppDatabase.kt`**

```kotlin
@Database(entities = [PendingPosition::class], version = 1)
abstract class AppDatabase : RoomDatabase() {
  abstract fun positionDao(): PositionDao
}
```

**Connectivité — `network/NetworkUtils.kt`**

```kotlin
object NetworkUtils {
  fun isOnline(context: Context): Boolean {
    val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    return cm.getNetworkCapabilities(cm.activeNetwork)
      ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
  }
}
```

**Client MQTT — `mqtt/MqttService.kt`**

```kotlin
class MqttService : Service() {
  private val client by lazy {
    MqttAndroidClient(this, "tcp://${BuildConfig.BROKER_HOST}:${Constants.BROKER_PORT}",
      "vehicule-${BuildConfig.VEHICLE_ID}")
  }

  override fun onCreate() {
    super.onCreate()
    client.connect(MqttConnectOptions().apply {
      isCleanSession = false        // session persistée côté broker
      keepAliveInterval = Constants.KEEP_ALIVE_S
      connectionTimeout = Constants.CONNECT_TIMEOUT_S
      isAutomaticReconnect = true   // reconnexion auto
    }, null, object : IMqttActionListener {
      override fun onSuccess(asyncActionToken: IMqttToken?) {
        syncService.flush()         // rejoue le buffer SQLite (synced = 0)
      }
      override fun onFailure(token: IMqttToken?, exception: Throwable) {
        // réessai automatique à la reconnexion
      }
    })
  }

  fun publish(position: PositionPayload, id: Long) {
    val message = MqttMessage(position.toJson()).apply {
      qos = 1
      isRetained = false
    }
    client.publish(Constants.topicOf(position.vehicleId), message, null,
      object : IMqttActionListener {
        override fun onSuccess(token: IMqttToken?) {
          dao.markSynced(id)        // synced = 1 après PUBACK
        }
        override fun onFailure(token: IMqttToken?, exception: Throwable) {
          // le message reste dans le buffer, nouvel essai plus tard
        }
      })
  }
}
```

**Synchronisation — `sync/SyncService.kt`**

```kotlin
suspend fun flush() {
  dao.pending().forEach { pos ->
    mqtt.publish(pos, pos.id)       // QoS 1 ; markSynced à la confirmation
  }
  dao.purgeSynced()                 // purge différée des entrées confirmées
}
```

**Collecte GPS — `location/LocationTrackingService.kt`**

```kotlin
val request = LocationRequest.Builder(
  Priority.PRIORITY_BALANCED_POWER_ACCURACY,
  Constants.COLLECT_INTERVAL_MS.toLong()
).build()

fusedLocationClient.requestLocationUpdates(request, callback, Looper.getMainLooper())
```

Priorité « équilibrée » (compromis précision/énergie) toutes les 30 s. Chaque
position est d'abord insérée en SQLite (`synced = false`), puis publiée si le
réseau est disponible ; sinon elle attend le prochain flush.

**Activité — `MainActivity.kt`**

Demande des permissions à l'exécution (`ACCESS_FINE_LOCATION`,
`ACCESS_COARSE_LOCATION`, `ACCESS_BACKGROUND_LOCATION`, `POST_NOTIFICATIONS`),
puis démarre `LocationTrackingService` (foreground) et `MqttService`.

### 7.5. Flux store-and-forward

```
GPS (30 s) ─▶ PositionPayload ─▶ SQLite (synced=false)
                                      │ publication MQTT QoS 1
                                      ▼
                              broker Mosquitto
                                      │ ack PUBACK
                                      ▼
                              SQLite : synced=true (purge différée)
reconnexion (10 s) ─▶ flush : rejoue les messages synced=false
                     avec leur timestamp d'origine (synced=true)
```

Le broker conserve la session (`cleanSession=false`), donc aucune position
n'est perdue pendant une coupure courte ; le buffer SQLite couvre les coupures
longues. Le dédoublonnage strict par timestamp côté serveur (section 6.3)
absorbe les doublons induits par le QoS 1 (« au moins une fois »).

---

## 8. PHASE 5 — COUCHE DE PRÉSENTATION : PWA USAGER

La PWA usager est l'interface destinée aux voyageurs : carte interactive des
bus en temps réel, consultation d'un véhicule et mode hors ligne. Cette
section reproduit le code source complet du mémoire (§ 8.1-8.2) puis marque
les écarts avec l'implémentation réelle du dépôt (`pwa-usager/`), qui fait
foi.

### 8.1. Structure du projet PWA

Arborescence du mémoire :

```text
pwa/
├── index.html
├── css/
│   └── style.css
├── js/
│   ├── app.js
│   ├── map.js
│   └── api.js
├── images/
│   ├── marker-bus-red.png
│   ├── marker-bus-blue.png
│   └── icon-192.png
├── manifest.json
└── service-worker.js
```

> **Écart (structure réelle)** : le dépôt organise la PWA dans `pwa-usager/`
> avec des fichiers à plat : `index.html`, `style.css`, `app.js`,
> `service-worker.js`, `manifest.webmanifest`. Il n'y a ni sous-dossiers
> `css/`/`js/`/`images/`, ni fichiers `map.js`/`api.js` (un seul `app.js`), ni
> images PNG (les marqueurs sont des `divIcon` CSS). La PWA est servie sur le
> port **8000** (`python3 -m http.server 8000`), pas sur 8080.

### 8.2. Code source complet de la PWA

**`pwa/index.html`** — squelette : bandeau hors ligne, en-tête avec filtre de
ligne et localisation, carte Leaflet, panneau d'information et compteur de bus.

```html
<!-- pwa/index.html -->
<!DOCTYPE html>
<html lang="fr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <meta name="theme-color" content="#1565C0">
    <meta name="description" content="Suivi en temps réel des bus d'Abidjan">
    <title>Fleet Tracker - Où est mon bus ?</title>

    <!-- PWA Manifest -->
    <link rel="manifest" href="/manifest.json">
    <link rel="icon" href="/images/icon-192.png">

    <!-- Leaflet CSS -->
    <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"
          integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="" />

    <!-- Application CSS -->
    <link rel="stylesheet" href="/css/style.css">
</head>
<body>
    <!-- Barre de statut hors ligne -->
    <div id="offline-banner" class="offline-banner hidden">
        ⚠ Connexion perdue — Données pouvant ne pas être à jour
    </div>

    <!-- En-tête -->
    <header class="app-header">
        <h1>🚌 Où est mon bus ?</h1>
        <div class="header-controls">
            <select id="lineFilter" class="line-filter">
                <option value="all">Toutes les lignes</option>
            </select>
            <button id="btnLocateMe" class="btn-locate" title="Ma position">📍</button>
        </div>
    </header>

    <!-- Carte interactive -->
    <div id="map" class="map-container"></div>

    <!-- Panneau d'information -->
    <div id="infoPanel" class="info-panel hidden">
        <div class="info-panel-header">
            <span id="infoBusId" class="bus-id"></span>
            <button id="btnCloseInfo" class="btn-close">✕</button>
        </div>
        <div class="info-panel-body">
            <div class="info-row">
                <span class="info-label">Ligne</span>
                <span id="infoLine" class="info-value"></span>
            </div>
            <div class="info-row">
                <span class="info-label">Vitesse</span>
                <span id="infoSpeed" class="info-value"></span>
            </div>
            <div class="info-row">
                <span class="info-label">Dernière mise à jour</span>
                <span id="infoTimestamp" class="info-value"></span>
            </div>
        </div>
    </div>

    <!-- Compteur de bus -->
    <div id="busCounter" class="bus-counter">
        <span id="activeBusCount">0</span> bus en service
    </div>

    <!-- Scripts -->
    <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"
            integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
    <script src="https://cdn.socket.io/4.7.4/socket.io.min.js"></script>
    <script src="/js/api.js"></script>
    <script src="/js/map.js"></script>
    <script src="/js/app.js"></script>
</body>
</html>
```

> **Écarts (réel `pwa-usager/index.html`)** : titre « SuiviBus — transports en
> temps réel », `theme-color #00A693` (identité « jour » teal, pas de bleu
> `#1565C0`), manifest lié en `manifest.webmanifest`, police Outfit +
> JetBrains Mono, Socket.IO 4.7.5. L'en-tête réel affiche l'état de connexion
> (`conn-dot`/`conn-text`) ; il n'y a **ni filtre de ligne, ni bouton de
> localisation, ni panneau d'information, ni compteur de bus** (état porté par
> la légende + le code couleur des marqueurs).

**`pwa/css/style.css`** — styles optimisés pour smartphones d'entrée de gamme.

```css
/* pwa/css/style.css */
/* ==============================================================
   Styles PWA Fleet Tracker — Interface usager
   Optimisé pour smartphones d'entrée de gamme
   ============================================================== */

* {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
}

body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
    height: 100vh;
    width: 100vw;
}

/* Bandeau hors ligne */
.offline-banner {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    background: #FF6F00;
    color: white;
    text-align: center;
    padding: 8px;
    font-size: 13px;
    font-weight: 500;
    z-index: 2000;
    transition: transform 0.3s ease;
}
.offline-banner.hidden {
    transform: translateY(-100%);
}

/* En-tête */
.app-header {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    background: #1565C0;
    color: white;
    padding: 10px 16px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    z-index: 1500;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
}
.app-header h1 {
    font-size: 16px;
    font-weight: 600;
}
.header-controls {
    display: flex;
    gap: 8px;
    align-items: center;
}
.line-filter {
    padding: 4px 8px;
    border: 1px solid rgba(255,255,255,0.3);
    border-radius: 4px;
    background: rgba(255,255,255,0.1);
    color: white;
    font-size: 13px;
}
.line-filter option { color: #333; }
.btn-locate {
    background: rgba(255,255,255,0.2);
    border: none;
    border-radius: 50%;
    width: 36px;
    height: 36px;
    font-size: 18px;
    cursor: pointer;
}

/* Carte */
.map-container {
    position: fixed;
    top: 48px;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 1000;
}

/* Panneau d'information */
.info-panel {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    background: white;
    border-radius: 16px 16px 0 0;
    box-shadow: 0 -4px 20px rgba(0,0,0,0.15);
    z-index: 1600;
    padding: 16px;
    transform: translateY(0);
    transition: transform 0.3s ease;
}
.info-panel.hidden {
    transform: translateY(100%);
}
.info-panel-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 12px;
}
.bus-id {
    font-size: 18px;
    font-weight: 700;
    color: #1565C0;
}
.btn-close {
    background: none;
    border: none;
    font-size: 20px;
    color: #999;
    cursor: pointer;
}
.info-row {
    display: flex;
    justify-content: space-between;
    padding: 8px 0;
    border-bottom: 1px solid #f0f0f0;
}
.info-label { color: #666; font-size: 14px; }
.info-value { font-weight: 600; font-size: 14px; }

/* Compteur de bus */
.bus-counter {
    position: fixed;
    bottom: 16px;
    left: 50%;
    transform: translateX(-50%);
    background: rgba(0,0,0,0.7);
    color: white;
    padding: 6px 16px;
    border-radius: 20px;
    font-size: 13px;
    z-index: 1400;
}
```

> **Écart (réel `pwa-usager/style.css`)** : identité « jour » teal
> (`#00A693`), police Outfit + JetBrains Mono, palette `#F6F8FB`. Pas de
> bandeau hors ligne, de panneau, ni de compteur — l'état est rendu par la
> pastille `.dot` (header) et les classes `ok`/`warn`/`err` des marqueurs
> (seuils 45 s / 180 s).

**`pwa/js/api.js`** — module de communication avec le serveur.

```js
// pwa/js/api.js
// ==============================================================
// Module API — Communication avec le serveur
// ==============================================================

const API = {
    baseUrl: window.location.hostname === 'localhost'
        ? 'http://localhost:3000/api'
        : '/api',

    async getPositions() {
        try {
            const response = await fetch(`${this.baseUrl}/positions`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } catch (error) {
            console.error('Erreur API getPositions:', error);
            return [];
        }
    },

    async getLines() {
        try {
            const response = await fetch(`${this.baseUrl}/lines`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } catch (error) {
            console.error('Erreur API getLines:', error);
            return [];
        }
    },

    async getVehicleHistory(vehicleId, from, to) {
        try {
            let url = `${this.baseUrl}/positions/${vehicleId}/history`;
            const params = new URLSearchParams();
            if (from) params.append('from', from);
            if (to) params.append('to', to);
            if (params.toString()) url += `?${params.toString()}`;

            const response = await fetch(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } catch (error) {
            console.error('Erreur API getVehicleHistory:', error);
            return [];
        }
    }
};
```

> **Écarts (réel `pwa-usager/app.js`)** : le serveur réel écoute sur le port
> **3001** (pas 3000) et les routes REST réelles sont
> `/api/vehicles/positions`, `/api/vehicles` (métadonnées lignes + véhicules)
> et `/api/vehicles/:id/history` (pagination `?limit=`, pas de fenêtre
> `from`/`to`). Les routes `/api/positions`, `/api/lines` du mémoire
> n'existent pas.

**`pwa/js/map.js`** — gestion de la carte Leaflet.

```js
// pwa/js/map.js
// ==============================================================
// Module Carte — Gestion de la carte Leaflet
// ==============================================================

const FleetMap = {
    map: null,
    markers: {},        // Marqueurs des véhicules, indexés par vehicleId
    lineColors: {},     // Couleurs associées à chaque ligne
    routeLayers: {},    // Tracés des lignes

    /**
     * Initialise la carte centrée sur Abidjan.
     */
    init() {
        this.map = L.map('map', {
            center: [5.3364, -4.0266],   // Centre d'Abidjan (Plateau)
            zoom: 13,
            zoomControl: true,
            attributionControl: true
        });

        // Tuiles OpenStreetMap
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
            maxZoom: 19,
            tileSize: 256
        }).addTo(this.map);

        return this;
    },

    /**
     * Ajoute ou met à jour un marqueur de véhicule sur la carte.
     */
    updateVehicle(data) {
        const { vehicleId, lineId, latitude, longitude, speed, timestamp } = data;
        const color = this.lineColors[lineId] || '#333';

        if (this.markers[vehicleId]) {
            // Mise à jour de la position existante (animation fluide)
            this.markers[vehicleId].setLatLng([latitude, longitude]);
            this.markers[vehicleId].setPopupContent(this.buildPopup(data));
        } else {
            // Création d'un nouveau marqueur
            const icon = L.divIcon({
                className: 'bus-marker',
                html: `<div style="background:${color};width:24px;height:24px;border-radius:50%;
                        border:3px solid white;box-shadow:0 2px 6px rgba(0,0,0,0.3);"></div>`,
                iconSize: [24, 24],
                iconAnchor: [12, 12]
            });

            const marker = L.marker([latitude, longitude], { icon })
                .bindPopup(this.buildPopup(data))
                .addTo(this.map);

            marker.on('click', () => {
                App.showInfoPanel(data);
            });

            this.markers[vehicleId] = marker;
        }

        // Stocker les données du dernier relevé
        this.markers[vehicleId]._fleetData = data;
    },

    /**
     * Construit le contenu HTML de la popup d'un marqueur.
     */
    buildPopup(data) {
        const time = new Date(data.timestamp).toLocaleTimeString('fr-FR');
        return `<b>${data.vehicleId}</b><br>
                Ligne: ${data.lineId}<br>
                Vitesse: ${Math.round(data.speed || 0)} km/h<br>
                Dernière MAJ: ${time}`;
    },

    /**
     * Dessine le tracé d'une ligne sur la carte.
     */
    addRoute(lineId, coordinates, color) {
        if (this.routeLayers[lineId]) {
            this.map.removeLayer(this.routeLayers[lineId]);
        }

        // Inverser les coordonnées [lng, lat] → [lat, lng] pour Leaflet
        const latLngs = coordinates.map(c => [c[1], c[0]]);

        this.routeLayers[lineId] = L.polyline(latLngs, {
            color: color,
            weight: 4,
            opacity: 0.6,
            dashArray: '8, 8'
        }).addTo(this.map);
    },

    /**
     * Filtre l'affichage pour n'afficher qu'une seule ligne.
     */
    filterByLine(lineId) {
        Object.keys(this.markers).forEach(vId => {
            const marker = this.markers[vId];
            const data = marker._fleetData;

            if (lineId === 'all' || data.lineId === lineId) {
                marker.addTo(this.map);
            } else {
                this.map.removeLayer(marker);
            }
        });
    },

    /**
     * Retourne le nombre de marqueurs actifs sur la carte.
     */
    getActiveCount() {
        return Object.keys(this.markers).length;
    },

    /**
     * Centre la carte sur la position de l'utilisateur.
     */
    locateUser() {
        this.map.locate({ setView: true, maxZoom: 16 });
    }
};
```

> **Écarts (réel `pwa-usager/app.js`)** : la carte réelle est centrée sur
> **Abidjan** `[5.3364, -4.0266]` (Plateau, coordonnées de `config/vehicles.json`),
> conformément au mémoire. Le marqueur réel est un `divIcon` avec pastille
> d'état `ok`/`warn`/`err` + libellé `vehicleId` ; le champ ligne réel est
> `vehicle.line` (pas `lineId`). Il n'y a pas de tracé de route (les lignes
> réelles exposent `waypoints`, pas `route.coordinates`) : seule une légende
> des couleurs est affichée.

**`pwa/js/app.js`** — initialisation, WebSocket et événements UI.

```js
// pwa/js/app.js
// ==============================================================
// Application principale PWA — Initialisation et WebSocket
// ==============================================================

const App = {
    socket: null,

    async init() {
        console.log('Fleet Tracker PWA — Initialisation...');

        // Initialiser la carte
        FleetMap.init();

        // Charger les lignes
        const lines = await API.getLines();
        const lineFilter = document.getElementById('lineFilter');

        lines.forEach(line => {
            FleetMap.lineColors[line.lineId] = line.color;

            // Ajouter au filtre
            const option = document.createElement('option');
            option.value = line.lineId;
            option.textContent = line.name;
            lineFilter.appendChild(option);

            // Dessiner le tracé
            if (line.route && line.route.coordinates) {
                FleetMap.addRoute(line.lineId, line.route.coordinates, line.color);
            }
        });

        // Charger les positions initiales
        const positions = await API.getPositions();
        positions.forEach(pos => FleetMap.updateVehicle(pos));
        this.updateBusCount();

        // Connecter le WebSocket
        this.connectWebSocket();

        // Événements UI
        lineFilter.addEventListener('change', (e) => {
            FleetMap.filterByLine(e.target.value);
        });

        document.getElementById('btnLocateMe').addEventListener('click', () => {
            FleetMap.locateUser();
        });

        document.getElementById('btnCloseInfo').addEventListener('click', () => {
            document.getElementById('infoPanel').classList.add('hidden');
        });

        // Gestion du mode hors ligne
        window.addEventListener('online', () => {
            document.getElementById('offline-banner').classList.add('hidden');
        });
        window.addEventListener('offline', () => {
            document.getElementById('offline-banner').classList.remove('hidden');
        });

        // Enregistrement du Service Worker
        if ('serviceWorker' in navigator) {
            try {
                await navigator.serviceWorker.register('/service-worker.js');
                console.log('Service Worker enregistré');
            } catch (err) {
                console.error('Erreur d\'enregistrement du Service Worker:', err);
            }
        }

        console.log('Fleet Tracker PWA — Prêt');
    },

    connectWebSocket() {
        const wsUrl = window.location.hostname === 'localhost'
            ? 'http://localhost:3000'
            : window.location.origin;

        this.socket = io(wsUrl, {
            transports: ['websocket', 'polling'],
            reconnection: true,
            reconnectionDelay: 2000,
            reconnectionAttempts: Infinity
        });

        this.socket.on('connect', () => {
            console.log('WebSocket connecté');
        });

        this.socket.on('positionUpdate', (data) => {
            FleetMap.updateVehicle(data);
            this.updateBusCount();
        });

        this.socket.on('disconnect', () => {
            console.log('WebSocket déconnecté');
        });
    },

    showInfoPanel(data) {
        document.getElementById('infoBusId').textContent = data.vehicleId;
        document.getElementById('infoLine').textContent = data.lineId;
        document.getElementById('infoSpeed').textContent = `${Math.round(data.speed || 0)} km/h`;
        document.getElementById('infoTimestamp').textContent = new Date(data.timestamp).toLocaleTimeString('fr-FR');
        document.getElementById('infoPanel').classList.remove('hidden');
    },

    updateBusCount() {
        document.getElementById('activeBusCount').textContent = FleetMap.getActiveCount();
    }
};

// Démarrage de l'application
document.addEventListener('DOMContentLoaded', () => App.init());
```

> **Écarts (réel `pwa-usager/app.js`)** : le client réel écoute
> **`position:update`** (pas `positionUpdate`) et **`system:status`**, avec
> indicateur de connexion serveur ; l'URL du serveur réel est déduite du
> port **3001** (pas 3000). Un intervalle (`markStale`, 15 s) recolorise les
> marqueurs selon l'âge réel de la position (45 s / 180 s). Pas de panneau,
> de compteur, de localisation ni de filtre par ligne.

**`pwa/service-worker.js`** — cache statique + stratégie réseau pour l'API.

```js
// pwa/service-worker.js
const CACHE_NAME = 'fleet-tracker-v1';
const STATIC_ASSETS = [
    '/',
    '/index.html',
    '/css/style.css',
    '/js/app.js',
    '/js/map.js',
    '/js/api.js',
    '/manifest.json'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_ASSETS))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then(names =>
            Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n)))
        )
    );
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    if (url.pathname.startsWith('/api/')) {
        // Network-first pour les données dynamiques
        event.respondWith(
            fetch(event.request).catch(() => caches.match(event.request))
        );
    } else {
        // Cache-first pour les ressources statiques
        event.respondWith(
            caches.match(event.request).then(cached =>
                cached || fetch(event.request).then(response => {
                    const clone = response.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
                    return response;
                })
            )
        );
    }
});
```

> **Écarts (réel `pwa-usager/service-worker.js`)** : cache **`prototype-pwa-v2`**,
> assets `./`, `./index.html`, `./style.css`, `./app.js`. Les requêtes
> `/api/*` **et** `/socket.io/*` ne sont **jamais** mises en cache (temps
> réel, mode avion = ressources statiques uniquement, fallback `index.html`).
> Le mémoire propose un network-first pour `/api/` : stratégie différente,
> non retenue.

**`pwa/manifest.json`** — manifeste d'installation.

```json
// pwa/manifest.json
{
    "name": "Fleet Tracker - Suivi des bus",
    "short_name": "FleetTracker",
    "description": "Suivi en temps réel des bus d'Abidjan",
    "start_url": "/",
    "display": "standalone",
    "background_color": "#ffffff",
    "theme_color": "#1565C0",
    "icons": [
        { "src": "/images/icon-192.png", "sizes": "192x192", "type": "image/png" }
    ]
}
```

> **Écart (réel `pwa-usager/manifest.webmanifest`)** : nom « SuiviBus —
> transports en temps réel », `short_name` « SuiviBus », `background_color
> #F6F8FB`, `theme_color #00A693`, sans icône PNG ni favicon.

### 8.3. Récapitulatif des écarts et lancement

| Aspect | Mémoire (§ 8) | Implémentation réelle (`pwa-usager/`) |
|---|---|---|
| Structure | `pwa/` (css/, js/, images/) | à plat dans `pwa-usager/` |
| Port du serveur | 3000 | **3001** |
| Routes API | `/api/positions`, `/api/lines` | `/api/vehicles/positions`, `/api/vehicles` |
| Historique | `/api/positions/:id/history?from&to` | `/api/vehicles/:id/history?limit=` |
| Événement Socket.IO | `positionUpdate` | **`position:update`** + `system:status` |
| Centre de la carte | Abidjan `[5.3364, -4.0266]` | Abidjan `[5.3364, -4.0266]` |
| Thème | bleu `#1565C0` | teal `#00A693` (identité « jour ») |
| Manifest | `manifest.json` + icône PNG | `manifest.webmanifest`, sans icône |
| SW | network-first `/api/` | jamais `/api/` ni `/socket.io` |
| Fonctions UI | filtre, localisation, panneau, compteur | légende + état des marqueurs |

Lancement de l'implémentation réelle :

```bash
cd pwa-usager && python3 -m http.server 8000
```

---

## 9. PHASE 6 — COUCHE DE PRÉSENTATION : TABLEAU DE BORD OPÉRATEUR

Le tableau de bord opérateur est l'interface de supervision du réseau : carte
Leaflet des véhicules en temps réel, liste détaillée avec états, KPIs et état
du broker. Comme la PWA, il repose sur Leaflet et Socket.IO, mais ajoute un
panneau de supervision latéral et la consultation de l'historique de trajet.
Cette section suit le mémoire (§ 9.1) puis marque les écarts avec
l'implémentation réelle du dépôt (`dashboard-operateur/`), qui fait foi.

### 9.1. Initialisation du projet Vue.js

Commandes du mémoire :

```bash
cd fleet-tracker/dashboard
npm create vite@latest . -- --template vue
npm install
npm install socket.io-client leaflet axios
```

> **Écarts (réel `dashboard-operateur/`)** : le dossier réel s'appelle
> `dashboard-operateur/` (Vue 3 + Vite + Leaflet + Socket.IO). Dépendances
> réelles : `vue`, `vite`, `@vitejs/plugin-vue`, `leaflet`,
> `socket.io-client`, `@fontsource-variable/geist`. **`axios` n'est pas
> utilisé** : les appels REST passent par `fetch` natif (`src/App.vue`).

### 9.2. Structure du projet

Arborescence à composants du mémoire :

```text
dashboard/
├── src/
│   ├── App.vue
│   ├── main.js
│   ├── components/
│   │   ├── DashboardMap.vue
│   │   ├── VehicleList.vue
│   │   ├── AlertPanel.vue
│   │   └── VehicleHistory.vue
│   ├── services/
│   │   ├── api.js
│   │   └── socket.js
│   └── assets/
│       └── dashboard.css
├── index.html
├── package.json
└── vite.config.js
```

> **Écarts (structure réelle)** :

| Mémoire (§ 9) | Réel (`dashboard-operateur/src/`) |
|---|---|
| `DashboardMap.vue` | `MapView.vue` (même rôle) |
| `VehicleList.vue` | `VehiclePanel.vue` (liste + filtre) |
| `AlertPanel.vue` | **non implémenté** (extension) |
| `VehicleHistory.vue` | **non implémenté** (extension) |
| `services/api.js` | pas de module API : `fetch` dans `App.vue` |
| `services/socket.js` | `services/socket.js` (identique) |
| `assets/dashboard.css` | styles dans `<style scoped>` des composants |
| — | `config.js` (serveur, seuils, couleurs — source de vérité) |

### 9.3. Code source réel — points clés

L'implémentation réelle reprend les mêmes principes que la PWA : carte
Leaflet, événements Socket.IO `position:update` et `system:status`, mêmes
seuils 45 s / 180 s. Extrait de `src/config.js` (source de vérité) :

```js
export const SERVER =
  import.meta.env.VITE_SERVER ||
  (location.hostname === 'localhost' || location.hostname === '127.0.0.1'
    ? 'http://localhost:3001'
    : location.origin);

export const THRESHOLDS = { normal: 45_000, delayed: 180_000 };
export const COLORS = {
  normal: '#22c55e',
  retard: '#f59e0b',
  coupure: '#ef4444',
  jamais: '#9aa4b2',
};
```

- 🟢 **normal** : position reçue depuis < 45 s
- 🟠 **retard modéré** : 45 s - 3 min
- 🔴 **coupure** : > 3 min
- ⚪ **jamais** : aucune position reçue

**`src/App.vue`** : layout en deux zones (carte `1fr` + panneau latéral
`340px`), KPIs (véhicules, en service, retards, coupures), état broker
(`system:status`) et socket ; `flyTo` sur sélection.

**`src/services/socket.js`** : client `io(SERVER)` avec reconnexion ; exposé
`onPosition` → `position:update`, `onStatus` → `system:status`.

**`src/MapView.vue`** : carte centrée sur Abidjan `[5.3364, -4.0266]`, marqueurs
`divIcon` colorés par état, `fitBounds` initial, `flyTo` exposé.

**`src/VehiclePanel.vue`** : liste des véhicules triable, filtrable par ligne
et par état, sélection synchrone avec la carte.

> **Écarts (fonctionnalités)** : le **panneau d'alertes** et l'**historique de
> trajet** du mémoire sont des **extensions non implémentées** dans le
> prototype. La supervision se limite aux états dérivés des seuils 45 s/180 s
> (plus le statut broker/socket). L'historique existe côté API
> (`/api/vehicles/:id/history`) mais aucune vue du dashboard ne le consomme.

### 9.4. Lancement

```bash
cd dashboard-operateur
npm install
npm run dev          # http://localhost:5173
```

---

## 10. PHASE 7 — MÉCANISMES DE RÉSILIENCE

Les mécanismes de résilience sont déjà intégrés dans le code des phases
précédentes. Ce récapitulatif (§ 10 du mémoire) localise chacun d'eux dans le
code du mémoire et dans l'implémentation réelle du dépôt.

| Mécanisme | Fichier (mémoire) | Fonction/Méthode | Implémentation réelle |
|---|---|---|---|
| Store-and-forward | `LocationTrackingService.kt` | `storeLocally()` | GPS → SQLite `pending` (`synced=0`), § 7.5 |
| Synchronisation du buffer | `SyncService.kt` | `syncPendingPositions()` | `SyncService.flush()` (§ 7.4) |
| Reconnexion MQTT automatique | `MqttService.kt` | `isAutomaticReconnect = true` | `MqttAndroidClient` (réf.) ; `reconnectPeriod: 10000` (`backend/mqtt/subscriber.js`) |
| Session persistante | `MqttService.kt` | `isCleanSession = false` | `clean: false` (`backend/mqtt/subscriber.js`) |
| Will message | `MqttService.kt` | `setWill(...)` | **non implémenté** (extension) |
| Validation des données | `mqttSubscriber.js` | `validatePositionData()` | `backend/utils/validate.js` → `validatePosition()` |
| Déduplication | `mqttSubscriber.js` | Index unique MongoDB | **Redis** : comparaison de timestamp (`subscriber.js`) — pas d'index unique |
| Gestion du buffer overflow | `SyncService.kt` | `trimBufferIfNeeded()` | **non implémenté** (extension) |
| Nettoyage périodique | `SyncService.kt` | `cleanupOldPositions()` | purge différée des entrées `synced=1` (référence) |
| Détection signal perdu | `supervisionService.js` | `checkVehicle()` | `server.js` : `setInterval` 30 s + `statusOf()` (45 s / 180 s) |
| Cache offline (PWA) | `service-worker.js` | stratégie cache-first | `pwa-usager/service-worker.js` — cache statique, **jamais** `/api/` |
| Bandeau hors ligne | `app.js` | événements `online`/`offline` | `pwa-usager/app.js` — état de connexion via Socket.IO (`conn-dot`) |

> **Écarts de localisation** : le dépôt réel n'a pas de
> `supervisionService.js` ni `checkVehicle()` — la supervision est le
> `setInterval` de `server.js`. La déduplication repose sur Redis
> (comparaison `timestamp`), pas sur un index unique MongoDB. `setWill`,
> `trimBufferIfNeeded()` et `cleanupOldPositions()` sont des **extensions**
> non implémentées. Les événements `online`/`offline` du bandeau mémoire sont
> remplacés par l'état Socket.IO dans la PWA réelle.

---

## 11. PHASE 8 — TESTS ET ÉVALUATION

Outils de test fournis par le mémoire (§ 11.1-11.3) puis réconciliés avec les
outils réels du dépôt (`backend/tools/`). Le tableau S1-S6 (§ 11.4) reprend
les scénarios de validation.

### 11.1. Simulateur de véhicules (mémoire, `scripts/vehicle-simulator.js`)

Simule 5 véhicules publiant des positions MQTT, pour les tests sans terminal
physique.

```js
// scripts/vehicle-simulator.js
// ==============================================================
// Simulateur de véhicules pour les tests
// Simule 5 véhicules publiant des positions MQTT
// ==============================================================

const mqtt = require('mqtt');

const BROKER = process.env.MQTT_BROKER || 'mqtt://localhost:1883';

// Itinéraires simulés (points le long des lignes d'Abidjan)
const routes = {
    L12: [
        [5.3196, -4.0167], [5.3250, -4.0200], [5.3406, -4.0266],
        [5.3370, -4.0350], [5.3328, -4.0444], [5.3400, -4.0600],
        [5.3472, -4.0769], [5.3520, -4.0850], [5.3556, -4.0917]
    ],
    L25: [
        [5.3500, -3.9833], [5.3450, -3.9770], [5.3389, -3.9700],
        [5.3300, -3.9850], [5.3250, -4.0050], [5.3150, -4.0080],
        [5.3050, -4.0100], [5.3000, -4.0110], [5.2944, -4.0117]
    ]
};

const vehicles = [
    { id: 'BUS-001', lineId: 'L12', routeIndex: 0, direction: 1 },
    { id: 'BUS-002', lineId: 'L12', routeIndex: 3, direction: 1 },
    { id: 'BUS-003', lineId: 'L12', routeIndex: 6, direction: -1 },
    { id: 'BUS-004', lineId: 'L25', routeIndex: 0, direction: 1 },
    { id: 'BUS-005', lineId: 'L25', routeIndex: 4, direction: 1 }
];

const client = mqtt.connect(BROKER, {
    clientId: 'vehicle-simulator',
    clean: true
});

client.on('connect', () => {
    console.log('Simulateur connecté au broker MQTT');
    console.log(`Simulation de ${vehicles.length} véhicules...`);

    // Publier les positions toutes les 30 secondes
    setInterval(() => {
        vehicles.forEach(vehicle => {
            const route = routes[vehicle.lineId];
            const point = route[vehicle.routeIndex];

            // Ajouter un peu de bruit GPS
            const lat = point[0] + (Math.random() - 0.5) * 0.001;
            const lng = point[1] + (Math.random() - 0.5) * 0.001;
            const speed = 15 + Math.random() * 30;

            const payload = JSON.stringify({
                vehicleId: vehicle.id,
                lineId: vehicle.lineId,
                latitude: lat,
                longitude: lng,
                speed: Math.round(speed * 10) / 10,
                heading: Math.random() * 360,
                accuracy: 5 + Math.random() * 15,
                batteryLevel: 50 + Math.floor(Math.random() * 50),
                networkType: '3G',
                timestamp: new Date().toISOString()
            });

            const topic = `transport/${vehicle.id}/position`;
            client.publish(topic, payload, { qos: 1 });

            console.log(`[${vehicle.id}] Position publiée: [${lat.toFixed(4)}, ${lng.toFixed(4)}] ${Math.round(speed)} km/h`);

            // Avancer le véhicule sur l'itinéraire
            vehicle.routeIndex += vehicle.direction;
            if (vehicle.routeIndex >= route.length - 1) vehicle.direction = -1;
            if (vehicle.routeIndex <= 0) vehicle.direction = 1;
        });
    }, 30000);
});

client.on('error', (err) => {
    console.error('Erreur simulateur:', err.message);
});
```

> **Écarts (réel `backend/tools/simulate.js`)** : le simulateur réel utilise
> `config/vehicles.json` (véhicules `V1`-`V5`, lignes `L1`/`L2`, coordonnées
> d'Abidjan, Côte d'Ivoire) et reproduit le comportement de l'app Android — nominal, réseau
> dégradé (`--latency`/`--loss`) et coupure + flush store-and-forward
> (`--offline-min`). Identifiants du mémoire (`BUS-001`, `L12`, `L25`) et
> champs `heading`/`accuracy`/`batteryLevel`/`networkType` : **extensions**
> (ignorées par la validation serveur). Lancement réel :

```bash
cd backend
npm run simulate -- --vehicles 5 --interval 10000 --duration-min 60
```

### 11.2. Script de simulation de coupure réseau (mémoire, `simulate-network-cut.sh`)

```bash
#!/bin/bash
# scripts/simulate-network-cut.sh
# ==============================================================
# Simule une coupure réseau pour tester le store-and-forward
# Usage: ./simulate-network-cut.sh <durée_en_secondes>
# ==============================================================

DURATION=${1:-300}   # Durée par défaut : 5 minutes (300 secondes)
INTERFACE="lo"       # Interface (lo pour localhost en test)

echo "=== Simulation de coupure réseau ==="
echo "Durée: ${DURATION}s"
echo ""

# Bloquer le trafic MQTT (port 1883)
echo "$(date +%T) — Coupure du trafic MQTT (port 1883)..."
sudo iptables -A INPUT -p tcp --dport 1883 -j DROP
sudo iptables -A OUTPUT -p tcp --dport 1883 -j DROP

echo "$(date +%T) — Trafic MQTT bloqué. Attente de ${DURATION}s..."
sleep $DURATION

# Rétablir le trafic
echo "$(date +%T) — Rétablissement du trafic MQTT..."
sudo iptables -D INPUT -p tcp --dport 1883 -j DROP
sudo iptables -D OUTPUT -p tcp --dport 1883 -j DROP

echo "$(date +%T) — Trafic MQTT rétabli"
echo "=== Fin de la simulation ==="
```

> **Écart (réel)** : aucune coupure `iptables` n'est nécessaire — le
> simulateur réel intègre la coupure en logiciel via
> `npm run simulate -- --offline-min 30` (déconnecte le client MQTT, met les
> messages en buffer, puis rejoue le buffer à la reconnexion avec leur
> timestamp d'origine et `synced:true`). L'approche `iptables` reste valable
> pour tester un vrai terminal Android.

### 11.3. Script de mesure de latence (mémoire, `scripts/measure-latency.js`)

```js
// scripts/measure-latency.js
// ==============================================================
// Mesure de la latence de bout en bout
// Publie des messages MQTT avec timestamp et mesure le temps
// de réception côté serveur
// ==============================================================

const mqtt = require('mqtt');
const io = require('socket.io-client');

const BROKER = 'mqtt://localhost:1883';
const WS_URL = 'http://localhost:3000';
const NUM_MEASUREMENTS = 100;
const INTERVAL_MS = 2000;

const latencies = [];
let measurementCount = 0;

// Connecter le WebSocket pour recevoir les mises à jour
const socket = io(WS_URL);

socket.on('positionUpdate', (data) => {
    if (data.vehicleId === 'LATENCY-TEST') {
        const sentAt = new Date(data.timestamp).getTime();
        const receivedAt = Date.now();
        const latency = receivedAt - sentAt;

        latencies.push(latency);
        measurementCount++;

        if (measurementCount >= NUM_MEASUREMENTS) {
            printResults();
            process.exit(0);
        }
    }
});

// Publier des positions de test
const mqttClient = mqtt.connect(BROKER);

mqttClient.on('connect', () => {
    console.log(`Démarrage de ${NUM_MEASUREMENTS} mesures de latence...`);

    const interval = setInterval(() => {
        if (measurementCount >= NUM_MEASUREMENTS) {
            clearInterval(interval);
            return;
        }

        const payload = JSON.stringify({
            vehicleId: 'LATENCY-TEST',
            lineId: 'L12',
            latitude: 5.3484 + Math.random() * 0.01,
            longitude: -4.0167 + Math.random() * 0.01,
            speed: 30,
            heading: 0,
            accuracy: 10,
            batteryLevel: 100,
            networkType: 'test',
            timestamp: new Date().toISOString()
        });

        mqttClient.publish('transport/LATENCY-TEST/position', payload, { qos: 1 });
    }, INTERVAL_MS);
});

function printResults() {
    latencies.sort((a, b) => a - b);

    const sum = latencies.reduce((a, b) => a + b, 0);
    const mean = sum / latencies.length;
    const p25 = latencies[Math.floor(latencies.length * 0.25)];
    const p50 = latencies[Math.floor(latencies.length * 0.50)];
    const p75 = latencies[Math.floor(latencies.length * 0.75)];
    const p90 = latencies[Math.floor(latencies.length * 0.90)];
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    const max = latencies[latencies.length - 1];
    const min = latencies[0];

    console.log('\n========================================');
    console.log('RÉSULTATS DE LATENCE (ms)');
    console.log('========================================');
    console.log(`Nombre de mesures : ${latencies.length}`);
    console.log(`Minimum          : ${min} ms`);
    console.log(`25e percentile   : ${p25} ms`);
    console.log(`Médiane (50e)    : ${p50} ms`);
    console.log(`Moyenne          : ${Math.round(mean)} ms`);
    console.log(`75e percentile   : ${p75} ms`);
    console.log(`90e percentile   : ${p90} ms`);
    console.log(`95e percentile   : ${p95} ms`);
    console.log(`Maximum          : ${max} ms`);
    console.log('========================================');

    console.log(`\nValeur cible (< 5000 ms) : ${p95 < 5000 ? '✓ ATTEINTE' : '✗ NON ATTEINTE'}`);
}
```

> **Écarts (réel `backend/tools/latency-check.js`)** : le client réel mesure
> la latence côté **serveur** (champ `latencyMs` calculé dans
> `subscriber.js` via `sentAt`), écoute l'événement **`position:update`**
> (pas `positionUpdate`) sur le port **3001** (pas 3000), et publie sur
> `transport/PROBE/position`. Rapport réel : moyenne, P50, P95, max.
> Lancement réel :

```bash
cd backend
npm run latency -- 60 5000
```

### 11.4. Scénarios de validation S1-S6

| Test | Description | Verdict attendu |
|---|---|---|
| S1 | Nominal — 5 véhicules, 60 min | Latence < 5 s, flux continu |
| S2 | Réseau dégradé (2G/Edge) | Pertes faibles, reconnexions OK |
| S3 | Coupure 30 min — store-and-forward | Aucune perte d'historique |
| S4 | Montée en charge (5/10/20) | Latence stable de 5 à 20 véhicules |
| S5 | Terminal limité (PWA, 2-4 Go RAM) | PWA fonctionnelle sur 2-4 Go RAM |
| S6 | Disponibilité 48 h | Uptime 48 h, flux sans coupure |

Protocoles complets : `tests/README.md`.

---

## 12. PHASE 9 — SÉCURISATION ET PRÉPARATION AU DÉPLOIEMENT

La sécurité du prototype en production repose sur le chiffrement TLS du broker
MQTT et l'authentification par mots de passe. En développement, le dépôt
utilise une config ouverte (`allow_anonymous true`, pas de TLS) — voir
`config/mosquitto.conf`.

### 12.1. Configuration TLS pour Mosquitto (production)

**Génération des certificats auto-signés** (développement uniquement — en
production, utiliser une autorité de certification reconnue) :

```bash
# Génération des certificats auto-signés (développement uniquement)
mkdir -p /etc/mosquitto/certs
cd /etc/mosquitto/certs

# Certificat d'autorité (CA)
openssl genrsa -out ca.key 2048
openssl req -new -x509 -days 365 -key ca.key -out ca.crt \
    -subj "/CN=Fleet Tracker CA"

# Certificat serveur
openssl genrsa -out server.key 2048
openssl req -new -key server.key -out server.csr \
    -subj "/CN=fleet-tracker-server"
openssl x509 -req -days 365 -in server.csr -CA ca.crt -CAkey ca.key \
    -CAcreateserial -out server.crt

chmod 600 server.key
```

**Configuration Mosquitto en production**
(`/etc/mosquitto/conf.d/fleet-tracker-prod.conf`) :

```bash
# /etc/mosquitto/conf.d/fleet-tracker-prod.conf
listener 8883 0.0.0.0
protocol mqtt

cafile /etc/mosquitto/certs/ca.crt
certfile /etc/mosquitto/certs/server.crt
keyfile /etc/mosquitto/certs/server.key

require_certificate false
allow_anonymous false
password_file /etc/mosquitto/passwd

persistence true
persistence_location /var/lib/mosquitto/
```

> **Écarts (réel `config/mosquitto.conf`)** : le prototype écoute en clair sur
> `1883` avec `allow_anonymous true` ; TLS (`listener 8883`), `password_file`
> et `require_certificate` sont les **extensions de production** du mémoire,
> non activées en développement. La persistance et les files d'attente
> (`max_queued_messages`, `max_inflight_messages`) sont déjà présentes dans la
> config réelle.

### 12.2. Création du fichier de mots de passe

```bash
# Créer un utilisateur pour chaque terminal embarqué (ex. : bus-001)
mosquitto_passwd -c /etc/mosquitto/passwd bus-001
mosquitto_passwd /etc/mosquitto/passwd bus-002
# puis recharger la config :
sudo systemctl reload mosquitto
```

> **Écart (réalité)** : les clients réels (backend `prototype-backend-sub`,
> simulateur `sim-*`) se connectent sans identifiants ; l'authentification
> nécessiterait de propager les identifiants dans `subscriber.js` et
> `simulate.js` (extension).

---

## 13. STRUCTURE COMPLÈTE DES FICHIERS DU PROJET

Arborescence cible du mémoire (§ 13) :

```text
fleet-tracker/
├── README.md
├── .gitignore
│
├── server/                           # Couche de traitement
│   ├── package.json
│   ├── .env
│   ├── server.js                     # Point d'entrée principal
│   ├── config/
│   │   ├── mongodb.js
│   │   └── redis.js
│   ├── models/
│   │   ├── Position.js
│   │   ├── Vehicle.js
│   │   ├── Line.js
│   │   └── Alert.js
│   ├── routes/
│   │   ├── positionRoutes.js
│   │   ├── vehicleRoutes.js
│   │   ├── lineRoutes.js
│   │   └── alertRoutes.js
│   ├── services/
│   │   ├── mqttSubscriber.js
│   │   └── supervisionService.js
│   ├── utils/
│   │   └── logger.js
│   └── logs/
│
├── pwa/                              # Couche de présentation (usager)
│   ├── index.html
│   ├── manifest.json
│   ├── service-worker.js
│   ├── css/
│   │   └── style.css
│   ├── js/
│   │   ├── app.js
│   │   ├── map.js
│   │   └── api.js
│   └── images/
│
├── dashboard/                        # Couche de présentation (opérateur)
│   ├── package.json
│   ├── vite.config.js
│   ├── index.html
│   └── src/
│       ├── main.js
│       ├── App.vue
│       ├── components/
│       │   ├── DashboardMap.vue
│       │   ├── VehicleList.vue
│       │   ├── AlertPanel.vue
│       │   └── VehicleHistory.vue
│       ├── services/
│       │   ├── api.js
│       │   └── socket.js
│       └── assets/
│           └── dashboard.css
│
├── android/                          # Couche embarquée
│   ├── app/
│   │   ├── build.gradle.kts
│   │   └── src/main/
│   │       ├── AndroidManifest.xml
│   │       ├── java/com/fleettracker/
│   │       │   ├── FleetTrackerApp.kt
│   │       │   ├── MainActivity.kt
│   │       │   ├── data/
│   │       │   │   ├── database/
│   │       │   │   │   ├── AppDatabase.kt
│   │       │   │   │   ├── PositionDao.kt
│   │       │   │   │   └── PendingPosition.kt
│   │       │   │   └── model/
│   │       │   │       └── PositionPayload.kt
│   │       │   ├── service/
│   │       │   │   ├── LocationTrackingService.kt
│   │       │   │   ├── MqttService.kt
│   │       │   │   └── SyncService.kt
│   │       │   └── util/
│   │       │       ├── Constants.kt
│   │       │       └── NetworkUtils.kt
│   │       └── res/
│   ├── build.gradle.kts
│   └── settings.gradle.kts
│
├── scripts/                          # Scripts utilitaires
│   ├── install-env.sh
│   ├── init-database.js
│   ├── vehicle-simulator.js
│   ├── measure-latency.js
│   ├── simulate-network-cut.sh
│   └── test-mqtt-broker.sh
│
├── tests/                            # Tests
│   ├── test-scenarios.md
│   └── results/
│
└── docs/                             # Documentation
    ├── architecture.md
    └── api-reference.md
```

> **Écart (structure réelle du dépôt)** :

| Mémoire (§ 13) | Réel (dépôt) |
|---|---|
| `server/` | `backend/` (`server.js`, `config/index.js`, `db/mongo.js` + `db/redis.js`, `models/position.js`, `api/routes.js`, `mqtt/subscriber.js`, `socket/events.js`, `tools/`, `utils/validate.js`) |
| `models/Vehicle.js`, `Line.js`, `Alert.js` | **absents** — seuls `Position.js` (extension) |
| `routes/*Routes.js` (4 fichiers) | un seul routeur `api/routes.js` |
| `services/mqttSubscriber.js` | `mqtt/subscriber.js` |
| `services/supervisionService.js` | **absent** — supervision dans `server.js` |
| `utils/logger.js` + `logs/` | **absent** — journalisation `console.log` |
| `pwa/` | `pwa-usager/` (à plat, sans `css/`/`js/`/`images/`) |
| `dashboard/` | `dashboard-operateur/` (composants réels § 9) |
| — | `terminal-chauffeur/` (**extension** — terminal embarqué web, voir § 13) |
| `android/app/src/main/java/com/fleettracker/` | `android/` = référence (README) |
| `scripts/` (6 scripts) | `scripts/install.sh` uniquement — le reste est dans `backend/tools/` |
| `tests/test-scenarios.md` + `results/` | `tests/README.md` (protocoles S1-S6) |
| `docs/architecture.md` + `api-reference.md` | `docs/plan-implementation.md`, `DESIGN.md`, `design-preview.html` |
| — | `config/` (`mosquitto.conf`, `vehicles.json`) |

---

## 14. CHRONOGRAMME D'IMPLÉMENTATION

| Phase | Activité | Durée estimée | Prérequis |
|---|---|---|---|
| Phase 1 | Infrastructure et configuration | 1 jour | Aucun |
| Phase 2 | Broker MQTT (Mosquitto) | 0,5 jour | Phase 1 |
| Phase 3 | Serveur applicatif (Node.js) | 3 jours | Phase 1 + 2 |
| Phase 4 | Application Android (Kotlin) | 4 jours | Phase 2 |
| Phase 5 | PWA usager | 2 jours | Phase 3 |
| Phase 6 | Tableau de bord (Vue.js) | 3 jours | Phase 3 |
| Phase 7 | Mécanismes de résilience | Intégré dans Phases 3-4 | — |
| Phase 8 | Tests et évaluation | 3 jours | Toutes les phases |
| Phase 9 | Sécurisation | 1 jour | Phase 8 |
| **TOTAL** | | **≈ 17,5 jours** | |

> **Note** : la Phase 4 (Android, 4 jours) est la plus longue ; dans le dépôt,
> elle est représentée par `android/README.md` (architecture de référence), le
> code backend étant opérationnel indépendamment via le simulateur (§ 11).

---

## 15. PROCÉDURE DE DÉMARRAGE COMPLET

Script de démarrage global proposé par le mémoire (`scripts/start-all.sh`) :

```bash
#!/bin/bash
# scripts/start-all.sh
# ==============================================================
# Démarre l'ensemble du système Fleet Tracker
# ==============================================================

echo "=========================================="
echo "  Fleet Tracker — Démarrage complet"
echo "=========================================="

# Vérifier les services
echo "[1/6] Vérification des services..."
for service in mongod redis-server mosquitto; do
    if ! systemctl is-active $service > /dev/null 2>&1; then
        echo "  Démarrage de $service..."
        sudo systemctl start $service
    fi
    echo "  ✓ $service actif"
done

# Initialiser la base de données (si nécessaire)
echo ""
echo "[2/6] Initialisation de la base de données..."
cd /path/to/fleet-tracker
node scripts/init-database.js

# Démarrer le serveur Node.js
echo ""
echo "[3/6] Démarrage du serveur applicatif..."
cd server
npm start &
SERVER_PID=$!
echo "  Serveur démarré (PID: $SERVER_PID)"
sleep 3

# Démarrer le serveur statique pour la PWA
echo ""
echo "[4/6] Démarrage du serveur PWA..."
cd ../pwa
npx serve -s . -l 8080 &
PWA_PID=$!
echo "  PWA disponible sur http://localhost:8080"

# Démarrer le tableau de bord
echo ""
echo "[5/6] Démarrage du tableau de bord..."
cd ../dashboard
npm run dev &
DASH_PID=$!
echo "  Dashboard disponible sur http://localhost:8081"

# Lancer le simulateur de véhicules
echo ""
echo "[6/6] Démarrage du simulateur de véhicules..."
cd ../scripts
node vehicle-simulator.js &
SIM_PID=$!
echo "  Simulateur démarré (5 véhicules)"

echo ""
echo "=========================================="
echo "  Fleet Tracker — Système opérationnel"
echo "=========================================="
echo ""
echo "  API REST    : http://localhost:3000/api"
echo "  PWA Usager  : http://localhost:8080"
echo "  Dashboard   : http://localhost:8081"
echo "  Broker MQTT : mqtt://localhost:1883"
echo ""
echo "  Pour arrêter : kill $SERVER_PID $PWA_PID $DASH_PID $SIM_PID"
echo ""

wait
```

> **Écarts (démarrage réel du dépôt)** :

| Étape mémoire | Commande réelle |
|---|---|
| `node scripts/init-database.js` | **aucun script d'init** — MongoDB et ses index sont créés au démarrage du serveur (`db/mongo.js`) |
| `cd server && npm start` | `cd backend && npm start` (port **3001**) |
| `cd pwa && npx serve -s . -l 8080` | `cd pwa-usager && python3 -m http.server 8000` (port **8000**) |
| `cd dashboard && npm run dev` | `cd dashboard-operateur && npm run dev` (port **5173**) |
| `node scripts/vehicle-simulator.js` | `cd backend && npm run simulate` |

Les services système (`systemctl start mongod redis-server mosquitto`) et
`scripts/install.sh` (copie de `config/mosquitto.conf`) restent valides sur
Ubuntu 22.04.

---

## 16. BASE DE DONNÉES MONGO DB

### 16.1. Connexion et index (`db/mongo.js`)

```js
export async function connectMongo() {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(dbName);

  await db.collection('positions').createIndex({ vehicleId: 1, timestamp: -1 });
  await db.collection('positions').createIndex({ location: '2dsphere' });
  return db;
}
```

- Index composite `(vehicleId, timestamp)` : lecture rapide de l'historique
  d'un véhicule, trié du plus récent au plus ancien.
- Index géospatial `2dsphere` : prêt pour les requêtes de proximité.

### 16.2. Modèle de document (`models/position.js`)

Conversion bidirectionnelle GeoJSON ↔ format API :

```js
export function toGeoJson(pos) {
  return {
    vehicleId: pos.vehicleId,
    location: { type: 'Point', coordinates: [pos.longitude, pos.latitude] },
    speed: pos.speed ?? 0,
    synced: pos.synced ?? false,
    timestamp: pos.timestamp,
    receivedAt: new Date(),
  };
}
```

---

## 17. CACHE REDIS

### 17.1. Clés et TTL (`db/redis.js`)

```js
export function createRedis() {
  const redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
    maxRetriesPerRequest: 2,
  });
  return redis;
}
```

Clé unique utilisée : `vehicle:last:{vehicleId}` → dernière position au format
API, avec expiration 43 200 s (12 h). L'accès temps réel (REST + Socket.IO)
passe par Redis, jamais par MongoDB.

### 17.2. Rôle dans l'architecture

- **Faible latence** de lecture (réponse de l'API en mémoire).
- **Continuité** : si le backend redémarre, la dernière position de chaque
  véhicule est reconstituée depuis Redis.
- **Anti-replay** : base du dédoublonnage strict par timestamp.

---

## 18. TERMINAL EMBARQUÉ CHAUFFEUR (EXTENSION WEB)

> **Extension** : le mémoire décrit le terminal embarqué comme une application
> Android sans interface (collecte GPS + buffer SQLite + publication MQTT).
> Ce prototype ajoute une déclinaison web (`terminal-chauffeur/`, port 8001)
> qui réunit dans le navigateur l'émetteur GPS **et** une interface
> conducteur (carte, arrêts, messages opérateur).

### 18.1. Rôle et flux

Le terminal remplit les deux rôles de la couche embarquée :

1. **Émetteur** : position simulée (parcours aller-retour des waypoints de la
   ligne, bruit GPS) ou GPS réel (`navigator.geolocation`), émise par défaut
   toutes les **30 s** (conforme II.3.1 ; 2/5/10 s disponibles pour la démo)
   par Socket.IO (`terminal:position`). Le backend valide puis
   **relaie sur MQTT** `transport/{vehicleId}/position` (QoS 1) : le message
   rejoint le pipeline standard (dédoublonnage, MongoDB, Redis,
   `position:update`). Le relais est assuré par `backend/mqtt/publisher.js`
   (client `prototype-backend-pub`).
2. **Affichage conducteur** : carte Leaflet (tracé de la ligne, arrêts,
   prochain arrêt, vitesse), état de connexion et taille du buffer.

**Store-and-forward** : si le socket est déconnecté (ou « coupure » simulée),
les positions sont accumulées dans un buffer (localStorage, cap 1 000,
purge > 6 h) puis rejouées à la reconnexion en **conservant leur timestamp
d'origine** — conformément au mécanisme du mémoire III.6.1 (les anciennes
positions sont archivées en historique mais ne remplacent pas l'état temps
réel).

### 18.2. Protocole Socket.IO

| Événement | Sens | Payload |
|---|---|---|
| `terminal:register` | terminal → serveur | `{ vehicleId }` |
| `terminal:config` | serveur → terminal | ligne + waypoints du véhicule |
| `terminal:position` | terminal → serveur | position (même schéma que le simulateur) |
| `terminal:ack` | serveur → terminal | `{ ok, errors? }` |
| `driver:message` | serveur → terminal | `{ vehicleId, text, operator, ts }` |

Le terminal rejoint la salle `vehicle:{id}` ; le serveur émet les messages
opérateur sur cette salle.

### 18.3. Messagerie opérateur → chauffeur

- **Dashboard** : input « Message au chauffeur… » par véhicule
  (`VehiclePanel.vue`) → `POST /api/vehicles/:id/message` (`{ text, operator }`).
- **Backend** (`api/routes.js`) : validation (1-200 caractères), stockage
  Redis `vehicle:message:{id}` (TTL 1 h, délivrance à la reconnexion),
  émission Socket.IO `driver:message` sur la salle, publication MQTT
  `command/{vehicleId}/announcement` (futur app Android).
- **Terminal** : bannière avec bouton d'acquittement.

### 18.4. Fichiers

| Fichier | Rôle |
|---|---|
| `terminal-chauffeur/index.html` | écran plein écran tablette |
| `terminal-chauffeur/style.css` | thème sombre, responsive mobile/tablette |
| `terminal-chauffeur/app.js` | émetteur + affichage + buffer + messagerie |
| `terminal-chauffeur/service-worker.js`, `manifest.webmanifest`, `icon.svg` | installable, cache statique |
| `backend/mqtt/publisher.js` | client MQTT émetteur du backend |
| `backend/socket/events.js` | `terminal:register/position`, `driver:message` |
| `backend/api/routes.js` | `POST /api/vehicles/:id/message` |
| `dashboard-operateur/src/VehiclePanel.vue` | envoi de message au chauffeur |

### 18.5. Lancement

```bash
cd terminal-chauffeur && python3 -m http.server 8001
# puis ouvrir http://HOST:8001/?vehicleId=V1
```

> **Note** : ne pas simuler deux fois le même véhicule (terminal + simulateur
> publient sur le même topic) — lancer le terminal sur un véhicule non simulé
> ou arrêter le simulateur.

---

## 19. LIMITES CONNUES ET PERSPECTIVES

- `allow_anonymous true` : à restreindre en production (`password_file`).
- Pas d'authentification sur l'API REST ni Socket.IO.
- Dédoublonnage strict par timestamp + **contrôle de continuité des
  horodatages** (voir § 5, module de validation) : un message antérieur à la
  dernière position connue est rejeté (`stats.reordered`). Le flush
  store-and-forward reste chronologique (monotone), il n'est donc pas affecté.
- Le front-end marque un véhicule inactif après 2 min sans position reçue
  (seuil `STALE_MS`).

### 19.1. Écarts entre le chapitre II (besoins) et l'implémentation réelle

| Besoin (ch. II) | Statut | Détail |
|---|---|---|
| Estimer le temps d'attente à l'arrêt (usagers) | **Perspective** | pas d'arrêts nommés ni calcul d'ETA ; seuls des waypoints et la vitesse |
| Détection des pannes | **Perspective** | aucun état « panne » modélisé |
| Détection des déviations d'itinéraire | **Perspective** | aucune comparaison position ↔ waypoints |
| Information proactive des usagers | **Perspective** | la messagerie couvre opérateur → chauffeur (terminal), pas usagers |
| Taux de ponctualité / fréquences / couverture (régulateur) | **Perspective** | aucun agrégat backend ; seule l'API historique par véhicule |

Écarts **traités dans le prototype** : tracé des lignes dans la PWA
(`pwa-usager/app.js`), vue historique dans le dashboard (sélection d'un
véhicule → liste des positions archivées + tracé en pointillés sur la carte),
messagerie opérateur → chauffeur (terminal chauffeur, § 18), **contrôle de
continuité des horodatages** (rejet des messages antérieurs à la dernière
position connue, `stats.reordered`), et **fréquence de collecte par défaut à
30 s** au terminal chauffeur (alignée sur II.3.1 ; 2–10 s restent disponibles
pour la démo).
- Le système de design complet est décrit dans `DESIGN.md`.
