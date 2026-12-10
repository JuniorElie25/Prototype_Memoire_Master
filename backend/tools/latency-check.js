import mqtt from 'mqtt';
import { io } from 'socket.io-client';
import { MongoClient } from 'mongodb';
import { mqttClientOptions } from '../mqtt/client-options.js';

// Mesure de latence de bout en bout (S1, S2, S4).
// Usage : node tools/latency-check.js [nbMessages] [intervalleMs]
// Envoie des messages MQTT (topic transport/PROBE/position) avec un champ
// sentAt, écoute l'événement Socket.IO position:update et calcule
// le temps de transit (latence réseau + traitement serveur).
// Nécessite PROBE_TOKEN : jeton viewer (node tools/mint-token.js --role viewer).

const URL = process.env.MQTT_URL || 'mqtts://localhost:8883';
const SERVER = process.env.SERVER || 'http://localhost:3001';
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const MONGODB_DB = process.env.MONGODB_DB || 'prototype_transport';

const N = parseInt(process.argv[2] || '30', 10);
const INTERVAL = parseInt(process.argv[3] || '2000', 10);

const client = mqtt.connect(URL, {
  clientId: 'latency-probe',
  ...mqttClientOptions(),
});
const socket = io(SERVER, {
  reconnection: true,
  auth: { token: process.env.PROBE_TOKEN || '' },
});

const samples = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

socket.on('connect', () => console.log('[probe] connecté au serveur', SERVER));
socket.on('position:update', (p) => {
  if (p.vehicleId === 'PROBE' && p.latencyMs !== null && p.latencyMs !== undefined) {
    samples.push(p.latencyMs);
    if (samples.length % 10 === 0) {
      console.log(`[probe] ${samples.length}/${N} échantillons (dernier : ${p.latencyMs} ms)`);
    }
  }
});

client.on('connect', async () => {
  console.log(`[probe] connecté au broker ${URL}, envoi de ${N} messages`);
  for (let i = 0; i < N; i++) {
    const msg = {
      vehicleId: 'PROBE',
      latitude: 5.3364 + (Math.random() - 0.5) * 0.004,
      longitude: -4.0266 + (Math.random() - 0.5) * 0.004,
      timestamp: new Date().toISOString(),
      speed: 30 + Math.random() * 20,
      sentAt: Date.now(),
    };
    client.publish('transport/PROBE/position', JSON.stringify(msg), { qos: 1 });
    await sleep(INTERVAL);
  }
  setTimeout(async () => {
    client.end();
    socket.disconnect();
    printReport();
    await cleanupProbe();
    process.exit(0);
  }, 4000);
});

async function cleanupProbe() {
  try {
    const mongo = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 3000 });
    await mongo.connect();
    await mongo
      .db(MONGODB_DB)
      .collection('positions')
      .deleteMany({ vehicleId: 'PROBE' });
    await mongo.close();
    console.log('[probe] positions PROBE nettoyées de MongoDB');
  } catch (err) {
    console.log('[probe] nettoyage Mongo ignoré :', err.message);
  }
}

function printReport() {
  if (!samples.length) {
    console.log('Aucun échantillon reçu (vérifier broker, serveur et Socket.IO).');
    return;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  const max = sorted[sorted.length - 1];
  console.log('\n=== Rapport latence (MQTT -> serveur -> Socket.IO) ===');
  console.log(`  Échantillons : ${samples.length}`);
  console.log(`  Moyenne      : ${avg.toFixed(1)} ms`);
  console.log(`  P50          : ${p50} ms`);
  console.log(`  P95          : ${p95} ms`);
  console.log(`  Max          : ${max} ms`);
}
