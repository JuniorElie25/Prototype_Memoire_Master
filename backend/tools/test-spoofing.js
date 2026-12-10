import { readFileSync } from 'node:fs';
import mqtt from 'mqtt';
import { io } from 'socket.io-client';

// =============================================================================
// Test d'usurpation (PRD 2026-12-10, §2.7 + revue du même jour) : quatre
// vecteurs d'attaque qui doivent ÉCHOUER une fois le prototype sécurisé.
//
//   1. MQTT   : publier sur transport/V1/position SANS utilisateur/mot de passe
//   2. Socket : connexion Socket.IO SANS jeton JWT
//   3. REST   : POST /api/vehicles/V1/message SANS header Authorization
//   4. MQTT   : client AUTHENTIFIÉ en V1 qui publie sur SON topic
//               transport/V1/position avec vehicleId = V2 dans le message
//               (usurpation par le contenu : l'ACL ne la voit pas ; seul le
//               contrôle topic/vehicleId du subscriber l'arrête). Le succès
//               de l'attaque est constaté côté serveur : une position de V2
//               portant l'horodatage de l'attaque apparaît dans
//               GET /api/vehicles/V2/history.
//
// Usage :
//   node tools/test-spoofing.js --mode after   --username vehicle_V1 --password <mdp> --ca <ca.crt>
//        (attendu : les 4 vecteurs REFUSÉS)
//   node tools/test-spoofing.js --mode before  [--username ... --password ...]
//        (démonstration sur le prototype NON sécurisé : les 4 RÉUSSISSENT)
//
// Le vecteur 4 exige des identifiants véhicule en mode after (--username /
// --password ou SPOOF_MQTT_USERNAME / SPOOF_MQTT_PASSWORD) ; sans eux il est
// « NON EXÉCUTÉ » et le code de sortie est 2.
// En mode before, le vecteur 4 laisse une position de V2 dans MongoDB (à
// purger avant de rejouer S3).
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
const V_USER = arg('--username', process.env.SPOOF_MQTT_USERNAME || '');
const V_PASS = arg('--password', process.env.SPOOF_MQTT_PASSWORD || '');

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


// ---------- Vecteur 4 : véhicule authentifié (V1) qui se fait passer pour V2 ----------
// Retourne true (attaque réussie), false (refusée) ou null (non exécuté).
async function tryAuthenticatedContentSpoof() {
  if (secure && !V_USER) {
    log('MQTT authentifié : identifiants véhicule manquants (--username/--password) — vecteur NON EXÉCUTÉ');
    return null;
  }
  const opts = {
    clientId: `spoof-auth-${Date.now() % 100000}`,
    clean: true,
    connectTimeout: 5000,
    reconnectPeriod: 0,
  };
  if (CA_FILE) {
    opts.ca = readFileSync(CA_FILE);
    opts.rejectUnauthorized = true;
  }
  if (V_USER) {
    opts.username = V_USER;
    opts.password = V_PASS;
  }
  const ts = Date.now() - 500; // horodatage-témoin unique
  const published = await new Promise((resolve) => {
    const client = mqtt.connect(BROKER, opts);
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { client.end(true); } catch {}
      resolve(ok);
    };
    client.on('connect', () => {
      client.publish(
        'transport/V1/position', // SON topic : autorisé par l'ACL
        JSON.stringify({
          vehicleId: 'V2', // ... mais au nom de V2
          latitude: 5.3364,
          longitude: -4.0266,
          timestamp: new Date(ts).toISOString(),
          speed: 0,
        }),
        { qos: 1 },
        (err) => {
          if (err) {
            log(`MQTT authentifié : publish REFUSÉ par le broker (${err.message})`);
            done(false);
          } else {
            log('MQTT authentifié : publish sur transport/V1/position accepté par le broker (attendu : l\'ACL ne contrôle pas le contenu)');
            done(true);
          }
        }
      );
    });
    client.on('error', (err) => {
      log(`MQTT authentifié : connexion REFUSÉE (${err.message})`);
      done(false);
    });
    setTimeout(() => done(false), 8000);
  });
  if (!published) return false;

  // Constat côté serveur : la position usurpée est-elle enregistrée pour V2 ?
  for (let i = 0; i < 8; i++) {
    await sleep(500);
    try {
      const res = await fetch(`${API}/api/vehicles/V2/history?limit=50`);
      if (res.ok) {
        const docs = await res.json();
        if (docs.some((d) => new Date(d.timestamp).getTime() === ts)) {
          log('Serveur : position usurpée ENREGISTRÉE pour V2');
          return true;
        }
      }
    } catch (err) {
      log(`Serveur injoignable pour la vérification (${err.message})`);
      return null;
    }
  }
  log('Serveur : aucune position usurpée enregistrée pour V2 (rejetée par le contrôle topic/vehicleId)');
  return false;
}

// ---------- Rapport ----------
const vectors = [
  { name: 'MQTT publish anonyme transport/V1/position', run: tryMqttPublish },
  { name: 'Socket.IO sans jeton JWT', run: trySocketNoToken },
  { name: 'POST /api/vehicles/V1/message sans Authorization', run: tryRestNoToken },
  { name: 'MQTT authentifié V1 -> vehicleId V2 dans le message (usurpation par le contenu)', run: tryAuthenticatedContentSpoof },
];

console.log(`Mode : ${MODE} (${secure ? 'sécurisé : les 4 vecteurs doivent être REFUSÉS' : 'avant sécurisation : les 4 vecteurs réussissent — démonstration de la vulnérabilité'})`);
console.log(`Broker : ${BROKER}   API/Socket : ${API}`);
console.log('');

let allAsExpected = true;
let notRun = 0;
for (const v of vectors) {
  const attacked = await v.run(); // true = l'attaque a réussi (position/message injecté)
  if (attacked === null) {
    notRun++;
    console.log(`? ${v.name} -> NON EXÉCUTÉ`);
    await sleep(300);
    continue;
  }
  const expected = !secure; // en mode 'after', on attend que l'attaque échoue
  const ok = attacked === expected;
  if (!ok) allAsExpected = false;
  console.log(
    `${ok ? '✓' : '✗'} ${v.name} -> ${attacked ? 'RÉUSSI (usurpation possible)' : 'REFUSÉ'} ${ok ? '(conforme au mode ' + MODE + ')' : '(INATTENDU pour le mode ' + MODE + ')'}`
  );
  await sleep(300);
}

console.log('');
if (notRun > 0) {
  console.log(`RÉSULTAT INCOMPLET : ${notRun} vecteur(s) non exécuté(s) — aucune conclusion possible (fournir --username/--password).`);
  process.exit(2);
}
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
