# CLAUDE.md — Prototype Master

Guide de travail pour les agents IA sur ce dépôt.

## Aperçu

- **Backend** (`backend/`) : Express + MQTT (`mqtt`), MongoDB (pilote natif `mongodb`), Redis (`ioredis`), Socket.IO. Port **3001**.
- **PWA usager** (`pwa-usager/`) : statique à plat (HTML/CSS/JS + service worker). Servi en HTTP (port **8000**).
- **Dashboard opérateur** (`dashboard-operateur/`) : Vue 3 + Vite + Leaflet + Socket.IO. Dev port **5173**.
- **Android** (`android/`) : référence/spec (voir `android/README.md`).
- **Config** (`config/`) : `mosquitto.conf`, `vehicles.json` (véhicules V1–V5, lignes L1/L2, coordonnées Abidjan, Côte d'Ivoire).

## Commandes

- Backend : `cd backend && npm start` (ou `npm run dev` pour `node --watch`).
- Simulateur de véhicules : `cd backend && npm run simulate`.
- Mesure de latence : `cd backend && npm run latency`.
- Dashboard : `cd dashboard-operateur && npm run dev` (Vite, port 5173) ; build : `npm run build`.
- PWA : `python3 -m http.server 8000` depuis `pwa-usager/`.

## Convention de langue

- Le travail de documentation (`docs/plan-implementation.md`) et les réponses aux utilisateurs se font en **français**.
- Les blocs de code reproduits depuis le mémoire doivent rester fidèles (y compris les fautes).

## Health Stack

Détecté le 2026-07-31 — rien n'est configuré pour le moment ; ces proxies sont utilisés par `/health` :

- **TypeScript** : absent (JS ESM + Vue SFC).
- **Tests** : aucun framework ni script `test` — proxy : `node --check` (syntaxe) + `npm run build` (dashboard).
- **Lint** : aucun configuré — proxy : `node --check`.
- **Build** : `dashboard-operateur` : `npm run build` (Vite).
- **Deps** : `npm audit --omit=dev` dans `backend/` et `dashboard-operateur/`.
- **Dead code** : knip absent.
- **Shell** : `scripts/install.sh` (22.04) et `scripts/install-ubuntu-25.04.sh` (25.04) ; shellcheck absent.
