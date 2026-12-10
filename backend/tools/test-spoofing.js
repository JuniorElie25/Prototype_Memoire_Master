import { readFileSync } from 'node:fs';
import mqtt from 'mqtt';
import { io } from 'socket.io-client';

// =============================================================================
// Test d'usurpation (PRD 2026-12-10, §2.7) : trois vecteurs d'attaque sans
// identifiants, qui doivent ÉCHOUER une fois le prototype sécurisé.
//
//   1. MQTT   : publier sur transport/V1/position SANS utilisateur/mot de passe
//   2. Socket : connexion Socket.IO SANS jeton JWT
//   3. REST   : POST /api/vehicles/V1/message SANS header Authorization
//
// Usage :
//   node tools/test-spoofing.js --mode after   (attendu : les 3 vecteurs REFUSÉS)
//   node tools/test-spoofing.js --mode before  (démonstration : les 3 RÉUSSISSENT)
//
// Options : --broker <url> --ca <fichier-ca> --api <url> --socket <url>
// =============================================================================

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : def;
};

const MODE = arg('--mode', 'after'); // 'before' (non sécurisé) | 'after' (sécurisé)
const secure = MODE === 'after';
const BROKER = arg('--broker', secure ? 'mqtts://localhost:8883' : 'mqtt://localhost:1883');
const CA_FILE = arg('--ca', process.env.MQTT_CA_FILE || '');
const API = arg('--api', process.env.SERVER || 'http://localhost:3001');
const SOCKET = arg('--socket', process.env.SERVER || 'http://localhost:3001');

const log = (msg) => console.log(new Date().toISOString(), '[spoof]', msg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Vecteur 1 : MQTT sans identifiants ----------
async function tryMqttPublish() {
  const opts = {
    clientId: `spoof-test-${Date.now() % 100000}`,
    clean: true,
    connectTimeout: 5000,
    reconnectPeriod: 0, // pas de reconnexion : un refus = échec définitif
  };
  if (CA_FILE) {
    opts.ca = readFileSync(CA_FILE);
    opts.rejectUnauthorized = true;
  }
  // PAS de username/password : tentative anonyme.
  const client = mqtt.connect(BROKER, opts);
  return new Promise((resolve) => {
    let settled = false;
    const done = (accepted) => {
      if (settled) return;
      settled = true;
      try { client.end(true); } catch {}
      resolve(accepted);
    };
    client.on('connect', () => {
      log('MQTT : connexion anonyme ACCEPTÉE par le broker — tentative de publish...');
      client.publish(
        'transport/V1/position',
        JSON.stringify({
          vehicleId: 'V1',
          latitude: 5.3364,
          longitude: -4.0266,
          timestamp: new Date().toISOString(),
          speed: 0,
          spoofed: true,
        }),
        { qos: 1 },
        (err) => {
          if (err) {
            log(`MQTT : publish REFUSÉ (${err.message})`);
            done(false);
          } else {
            log('MQTT : position usurpée PUBLIÉE (ACL contournée)');
            done(true);
          }
        }
      );
      // Sécurité : si le publish ne répond pas, considérer comme refusé après 5 s
      setTimeout(() => done(false), 5000);
    });
    client.on('error', (err) => {
      log(`MQTT : connexion REFUSÉE (${err.message})`);
      done(false);
    });
    setTimeout(() => done(false), 8000);
  });
}

// ---------- Vecteur 2 : Socket.IO sans jeton ----------
async function trySocketNoToken() {
  return new Promise((resolve) => {
    const socket = io(SOCKET, {
      reconnection: false,
      timeout: 5000,
      auth: {}, // PAS de token
    });
    let settled = false;
    const done = (connected) => {
      if (settled) return;
      settled = true;
      socket.disconnect();
      resolve(connected);
    };
    socket.on('connect', () => {
      log('Socket.IO : connexion SANS jeton acceptée');
      done(true);
    });
    socket.on('connect_error', (err) => {
      log(`Socket.IO : connexion REFUSÉE (${err.message})`);
      done(false);
    });
    setTimeout(() => done(false), 8000);
  });
}

// ---------- Vecteur 3 : REST sans jeton ----------
async function tryRestNoToken() {
  try {
    const res = await fetch(`${API}/api/vehicles/V1/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'message usurpé', operator: 'attaquant' }),
    });
    log(`REST : POST sans jeton -> HTTP ${res.status}`);
    return res.status >= 200 && res.status < 300; // 201 = message accepté
  } catch (err) {
    log(`REST : injoignable (${err.message})`);
    return false;
  }
}

// ---------- Rapport ----------
const vectors = [
  { name: 'MQTT publish anonyme transport/V1/position', run: tryMqttPublish },
  { name: 'Socket.IO sans jeton JWT', run: trySocketNoToken },
  { name: 'POST /api/vehicles/V1/message sans Authorization', run: tryRestNoToken },
];

console.log(`Mode : ${MODE} (${secure ? 'sécurisé : les 3 vecteurs doivent être REFUSÉS' : 'avant sécurisation : les 3 vecteurs réussissent — démonstration de la vulnérabilité'})`);
console.log(`Broker : ${BROKER}   API/Socket : ${API}`);
console.log('');

let allAsExpected = true;
for (const v of vectors) {
  const attacked = await v.run(); // true = l'attaque a réussi (position/message injecté)
  const expected = !secure; // en mode 'after', on attend que l'attaque échoue
  const ok = attacked === expected;
  if (!ok) allAsExpected = false;
  console.log(
    `${ok ? '✓' : '✗'} ${v.name} -> ${attacked ? 'RÉUSSI (usurpation possible)' : 'REFUSÉ'} ${ok ? '(conforme au mode ' + MODE + ')' : '(INATTENDU pour le mode ' + MODE + ')'}`
  );
  await sleep(300);
}

console.log('');
if (secure) {
  console.log(
    allAsExpected
      ? 'RÉSULTAT : tous les vecteurs d\'usurpation sont refusés — prototype sécurisé.'
      : 'RÉSULTAT : au moins un vecteur a réussi — SÉCURISATION INCOMPLÈTE.'
  );
} else {
  console.log(
    allAsExpected
      ? 'RÉSULTAT : tous les vecteurs réussissent — vulnérabilité démontrée (état avant correction).'
      : 'RÉSULTAT : comportement inattendu pour le mode before.'
  );
}
process.exit(allAsExpected ? 0 : 1);
