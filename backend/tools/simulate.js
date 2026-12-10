import { readFileSync } from 'node:fs';
import mqtt from 'mqtt';
import { vehicleConfig } from '../config/index.js';
import { posAlongRoute } from './route.js';

// Simulateur de véhicules (S1, S2, S3, S4).
// Options :
//   --vehicles N        nombre de véhicules simulés (défaut : 5)
//   --vehicle-ids a,b   véhicules précis (ex. V2 ou V1,V3) ; prioritaire sur --vehicles
//   --interval ms       période de publication (défaut : 10000)
//   --latency ms        latence ajoutée par message (réseau dégradé, S2)
//   --loss %            probabilité de perte (0-100, S2)
//   --offline-min M     coupure réseau de M minutes puis flush store-and-forward (S3)
//   --offline-delay-min d  délai avant la coupure (défaut : 2 min)
//   --duration-min D    durée totale de la simulation en minutes (0 = illimité)
//   --broker url        URL du broker MQTT (défaut : env MQTT_URL ou mqtts://localhost:8883)
//   --username u        utilisateur MQTT (défaut : env MQTT_USERNAME, ex. vehicle_V1)
//   --password p        mot de passe MQTT (défaut : env MQTT_PASSWORD)
//   --ca fichier        certificat CA pour mqtts:// (défaut : env MQTT_CA_FILE)
//
// Avec un broker sécurisé (ACL par véhicule), un compte MQTT ne peut publier que
// sur le topic de SON véhicule : lancer UNE instance par véhicule, avec le
// compte correspondant (tout autre topic est silencieusement ignoré par le
// broker ; le compteur « Émis » ne mesure que les accusés de réception, pas la
// livraison — vérifier toujours dans MongoDB) :
//   node tools/simulate.js --vehicle-ids V2 --username vehicle_V2 --password ...
// ou utiliser les variables d'environnement MQTT_USERNAME/MQTT_PASSWORD.

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : def;
};

const IDS = arg('--vehicle-ids', '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);
const INTERVAL = parseInt(arg('--interval', '10000'), 10);
const LATENCY = parseInt(arg('--latency', '0'), 10);
const LOSS = parseFloat(arg('--loss', '0'));
const OFFLINE_MIN = parseFloat(arg('--offline-min', '0'));
const OFFLINE_DELAY_MIN = parseFloat(arg('--offline-delay-min', '2'));
const DURATION_MIN = parseInt(arg('--duration-min', '0'), 10);
const URL = arg('--broker', process.env.MQTT_URL || 'mqtts://localhost:8883');
const USERNAME = arg('--username', process.env.MQTT_USERNAME || '');
const PASSWORD = arg('--password', process.env.MQTT_PASSWORD || '');
const CA_FILE = arg('--ca', process.env.MQTT_CA_FILE || '');

function connectOptions() {
  const opts = {
    // Suffixe aléatoire : plusieurs instances lancées simultanément ne doivent
    // pas partager un clientId (le broker déconnecterait la précédente).
    clientId: `sim-${Date.now() % 100000}-${Math.random().toString(36).slice(2, 8)}`,
    clean: true,
    keepalive: 60,
    reconnectPeriod: 10000,
    protocolVersion: 4,
  };
  if (USERNAME) {
    opts.username = USERNAME;
    opts.password = PASSWORD;
  }
  if (CA_FILE) {
    opts.ca = readFileSync(CA_FILE);
    opts.rejectUnauthorized = true;
  }
  return opts;
}

const selected = IDS.length
  ? vehicleConfig.vehicles.filter((v) => IDS.includes(v.id))
  : vehicleConfig.vehicles.slice(0, parseInt(arg('--vehicles', String(vehicleConfig.vehicles.length)), 10));
const COUNT = selected.length;
if (IDS.length && COUNT !== IDS.length) {
  const known = vehicleConfig.vehicles.map((v) => v.id).join(', ');
  console.error(`--vehicle-ids : identifiant(s) inconnu(s) dans config/vehicles.json (connus : ${known})`);
  process.exit(1);
}
const routes = vehicleConfig.lines;

const state = selected.map((v, i) => {
  const speed = 25 + ((i * 7) % 20);
  const line = routes[v.line];
  return {
    id: v.id,
    line: v.line,
    waypoints: line.waypoints,
    speed, // km/h
    progress: (i * 400) % 6000, // m
  };
});

const buffer = [];

function makeClient() {
  const c = mqtt.connect(URL, connectOptions());
  c.on('error', (err) => {
    if (online) log(`erreur : ${err.message}`);
  });
  return c;
}

let client = makeClient();

let online = true;
let lost = 0;
let sent = 0;
let flushed = 0;

const log = (msg) => console.log(new Date().toISOString(), '[sim]', msg);

const STARTED = Date.now();
let offlineAt = OFFLINE_MIN > 0 ? STARTED + OFFLINE_DELAY_MIN * 60_000 : null;
let offlineUntil = offlineAt !== null ? offlineAt + OFFLINE_MIN * 60_000 : null;

function publishMsg(vehicle) {
  const pos = posAlongRoute(vehicle.waypoints, vehicle.progress);
  const msg = {
    vehicleId: vehicle.id,
    latitude: pos.latitude,
    longitude: pos.longitude,
    timestamp: new Date().toISOString(),
    speed: vehicle.speed,
    synced: online,
  };
  const topic = `transport/${vehicle.id}/position`;

  if (LOSS > 0 && Math.random() * 100 < LOSS) {
    lost++;
    return;
  }

  if (!online) {
    buffer.push(msg);
    return;
  }

  client.publish(topic, JSON.stringify(msg), { qos: 1 }, (err) => {
    if (err) buffer.push(msg);
    else sent++;
  });
}

function tick() {
  const now = Date.now();

  if (offlineAt !== null && now >= offlineAt && online) {
    online = false;
    log(`coupure réseau simulée (${OFFLINE_MIN} min), ${buffer.length} messages déjà en buffer`);
    try {
      client.end(true);
    } catch {}
    return;
  }

  if (offlineUntil !== null && now >= offlineUntil && !online) {
    log('fin de coupure, reconnexion...');
    reconnect();
    return;
  }

  for (const v of state) {
    v.progress += (v.speed / 3.6) * (INTERVAL / 1000);
    if (LATENCY > 0) {
      setTimeout(() => publishMsg(v), Math.floor(Math.random() * LATENCY));
    } else {
      publishMsg(v);
    }
  }
}

function reconnect() {
  client = makeClient();
  client.on('connect', () => {
    online = true;
    offlineAt = null;
    offlineUntil = null;
    log(`reconnecté, flush de ${buffer.length} messages bufferisés (store-and-forward)`);
    flushBuffer();
  });
}

function flushBuffer() {
  const msg = buffer.shift();
  if (!msg) {
    log(`flush terminé (${flushed} messages renvoyés, ${lost} perdus)`);
    return;
  }
  // Rejouer le message avec son timestamp d'origine, en marquant synced:true
  const out = { ...msg, synced: true };
  client.publish(
    `transport/${msg.vehicleId}/position`,
    JSON.stringify(out),
    { qos: 1 },
    (err) => {
      if (err) {
        buffer.unshift(msg);
      } else {
        flushed++;
      }
      setTimeout(flushBuffer, 50);
    }
  );
}

client.on('connect', () => {
  log(`connecté au broker ${URL}`);
  log(`simulation : ${COUNT} véhicules, intervalle ${INTERVAL} ms, latence ${LATENCY} ms, pertes ${LOSS} %`);
});

const timer = setInterval(tick, INTERVAL);
log(`démarrage de la simulation (${COUNT} véhicules, 2 lignes)`);

if (DURATION_MIN > 0) {
  setTimeout(() => {
    clearInterval(timer);
    log(`fin de simulation après ${DURATION_MIN} min. Émis : ${sent}, perdus : ${lost}, flushés : ${flushed}`);
    process.exit(0);
  }, DURATION_MIN * 60_000);
}
