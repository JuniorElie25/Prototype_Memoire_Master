# Protocoles de tests S1-S6

Ce document décrit les scénarios de test du prototype, les commandes à lancer
et les indicateurs à relever. Toutes les commandes backend se lancent depuis
le dossier `backend/` (après `npm install`).

## Prérequis communs

- Broker Mosquitto actif (port 1883) — `systemctl status mosquitto`
- Backend démarré : `cd backend && npm start`
- Services MongoDB et Redis actifs.

## S1 — Fonctionnement nominal (latence)

5 véhicules simulés pendant 60 min, réseau local, mesures de latence.

```bash
# Terminal 1 — simulation nominale
npm run simulate -- --vehicles 5 --interval 10000 --duration-min 60

# Terminal 2 — mesure de latence de bout en bout
npm run latency -- 60 5000
```

Indicateurs : latence moyenne / P50 / P95 / max (MQTT → serveur → Socket.IO).

## S2 — Réseau dégradé (2G/Edge)

Ajout de latence réseau et de pertes de paquets côté émission.

```bash
npm run simulate -- --vehicles 5 --interval 10000 --latency 800 --loss 10 --duration-min 30
npm run latency -- 60 10000
```

Indicateurs : latence sous charge dégradée, taux de pertes (compteur `lost`
du simulateur vs statistiques serveur `stats.rejected`), comportement des
reconnexions (journaux `[mqtt] reconnexion en cours...`).

## S3 — Coupure réseau 30 min (store-and-forward)

Simulation d'une coupure de 30 minutes : le simulateur bufferise les
messages localement (comme SQLite côté Android) puis les rejoue à la
reconnexion avec leur timestamp d'origine (`synced: true`).

```bash
# Coupure après 2 min, pendant 30 min, puis flush
npm run simulate -- --vehicles 5 --interval 10000 --offline-min 30 --duration-min 45

# Variante accélérée : coupure après 30 s, pendant 2 min (validation rapide)
npm run simulate -- --vehicles 5 --interval 10000 --offline-min 2 --offline-delay-min 0.5 --duration-min 5
```

Pendant la coupure : vérifier dans le dashboard que les véhicules passent
🟠 (45 s) puis 🔴 (> 3 min).

Indicateurs :
- messages bufferisés puis `flush` complet à la reconnexion,
- continuité de l'historique : `GET /api/vehicles/V1/history?limit=200`
  doit contenir les positions émises pendant la coupure (stock-and-forward),
- l'état temps réel n'est pas surchargé par le replay (Redis conserve la
  dernière position la plus récente).

## S4 — Montée en charge

3 paliers : 5, 10, 20 véhicules simulés (intervalle 5 s).

```bash
npm run simulate -- --vehicles 5  --interval 5000 --duration-min 10
npm run simulate -- --vehicles 10 --interval 5000 --duration-min 10
npm run simulate -- --vehicles 20 --interval 5000 --duration-min 10
npm run latency -- 50 1000
```

Indicateurs :
- latence par palier (latency-check),
- charge serveur : `htop`, `mongostat`, `redis-cli INFO stats`,
- volume MongoDB : `mongosh prototype_transport --eval "db.positions.countDocuments()"`.

## S5 — Terminal limité (PWA sur smartphone modeste)

PWA usager ouverte sur Infinix Hot 12 Play (4 Go RAM, Android 12, 4G) et
émulateur Android 10 (2 Go RAM).

```bash
# Servir la PWA
cd pwa-usager && python3 -m http.server 8000
# Ouvrir http://<IP_VM>:8000 dans le navigateur du smartphone
```

Indicateurs :
- temps de chargement initial (onglet Réseau / DevTools Remote ou PageSpeed),
- fluidité du défilement de la carte, utilisation mémoire (chrome://gpu),
- fonctionnement du service worker en mode avion (cache statique).

## S6 — Disponibilité 48 h

Supervision continue de 48 h : services + flux.

```bash
# Surveillance des services
systemctl status mongod redis-server mosquitto --no-pager
# Surveillance du flux (positions reçues / min via l'API)
watch -n 60 'curl -s localhost:3001/api/system/status'
# Compteurs côté serveur : stats.received / accepted / rejected
# Disponibilité de la VM et du réseau : uptime, ping
```

Indicateurs :
- uptime des 3 services et du backend,
- continuité du flux de positions (pas d'interruption > 60 s),
- aucune fuite mémoire visible (RSS stable dans `htop`).

## Récapitulatif des hypothèses

| Test | Hypothèse vérifiée | Verdict attendu |
|------|--------------------|-----------------|
| S1   | H1 architecture modulaire | Latence < 5 s, flux continu |
| S2   | H2 continuité en réseau dégradé | Pertes faibles, reconnexions OK |
| S3   | H2 store-and-forward | Aucune perte d'historique |
| S4   | H1 passage à l'échelle | Latence stable de 5 à 20 véhicules |
| S5   | H3 accessibilité terminaux modestes | PWA fonctionnelle sur 2-4 Go RAM |
| S6   | H2 disponibilité | Uptime 48 h, flux sans coupure |
