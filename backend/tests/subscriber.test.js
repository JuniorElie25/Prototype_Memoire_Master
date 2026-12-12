import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageHandler, vehicleIdFromTopic } from '../mqtt/subscriber.js';
import { openInbox, InboxError } from '../inbox/sqlite-inbox.js';

// Mocks : collection Mongo simulant l'index unique { vehicleId, timestamp },
// Redis en Map, io qui enregistre les émissions.
function makeMocks() {
  const seen = new Set();
  const inserted = [];
  const positions = {
    insertOne: async (doc) => {
      const key = `${doc.vehicleId}|${new Date(doc.timestamp).getTime()}`;
      if (seen.has(key)) {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      seen.add(key);
      inserted.push(doc);
      return { insertedId: key };
    },
    // Chaîne find().sort().limit().toArray() fidèle au driver Mongo réel :
    // retourne le doc le plus récent du véhicule selon `inserted` (historique).
    find: (query) => ({
      sort: () => ({
        limit: () => ({
          toArray: async () =>
            inserted
              .filter((d) => d.vehicleId === query.vehicleId)
              .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
              .slice(0, 1),
        }),
      }),
    }),
    // findOne({vehicleId, timestamp}) : doc exact pour la règle 11000 (5C).
    findOne: async (q) =>
      inserted.find(
        (d) =>
          d.vehicleId === q.vehicleId &&
          new Date(d.timestamp).getTime() === new Date(q.timestamp).getTime()
      ) ?? null,
  };
  // Préhistorique Mongo pour les tests d'amorçage (avant tout message reçu).
  const seedMongo = (vehicleId, ts) => {
    const doc = {
      vehicleId,
      location: { type: 'Point', coordinates: [-4.0266, 5.3364] },
      speed: 0,
      synced: false,
      timestamp: new Date(ts),
      receivedAt: new Date(ts),
    };
    const key = `${vehicleId}|${new Date(ts).getTime()}`;
    if (!seen.has(key)) {
      seen.add(key);
      inserted.push(doc);
    }
  };
  const redisStore = new Map();
  const redisSets = [];
  const redis = {
    get: async (k) => redisStore.get(k) ?? null,
    set: async (...args) => {
      redisSets.push(args);
      redisStore.set(args[0], args[1]);
      return 'OK';
    },
  };
  const emitted = [];
  const io = { emit: (ev, payload) => emitted.push({ ev, payload }) };
  const stats = {
    received: 0,
    accepted: 0,
    rejected: 0,
    duplicates: 0,
    reordered: 0,
    errors: 0,
    conflicts: 0, // catégorie terminale (5C : 11000 avec doc existant différent)
    seedErrors: 0, // diagnostic hors invariant (lecture Redis/Mongo d'amorçage)
    diffusionErrors: 0, // diagnostic hors invariant (écriture Redis / émission Socket.IO)
    inboxErrors: 0, // diagnostic hors invariant (erreurs inbox SQLite, ex. SQLITE_FULL)
    lastActivity: null,
  };
  const lastTsByVehicle = new Map();
  const vehiclesById = { V1: { id: 'V1', line: 'L1', label: 'Bus 1' } };
  // Inbox SQLite RÉELLE en mémoire (6B) : aucun broker ni Mongo réel.
  const inbox = openInbox(':memory:');
  const handler = createMessageHandler({
    positions,
    redis,
    io,
    stats,
    log: () => {},
    lastTsByVehicle,
    vehiclesById,
    inbox,
  });
  return {
    handler,
    stats,
    inserted,
    positions,
    seedMongo,
    redis,
    io,
    inbox,
    redisStore,
    redisSets,
    emitted,
    lastTsByVehicle,
    queues: handler._queues, // exposé par createMessageHandler pour les tests de concurrence
  };
}

const msg = (vehicleId, ts, extra = {}) =>
  JSON.stringify({
    vehicleId,
    latitude: 5.3364,
    longitude: -4.0266,
    timestamp: new Date(ts).toISOString(),
    speed: 30,
    ...extra,
  });

test('message récent : écrit Mongo + Redis + Socket.IO, accepted++', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.reordered, 0);
  assert.equal(m.inserted.length, 1);
  assert.equal(m.redisSets.length, 1);
  assert.equal(m.emitted.filter((e) => e.ev === 'position:update').length, 1);
  assert.equal(m.emitted[0].payload.line, 'L1');
});

test('message arrivé en retard (rejeu S3) : TOUJOURS écrit dans Mongo, mais reordered++ sans Redis ni Socket.IO', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  const tOld = t0 - 60_000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  assert.equal(m.inserted.length, 2, 'le message ancien doit être enregistré');
  assert.equal(m.stats.reordered, 1);
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.redisSets.length, 1, 'pas de mise à jour Redis pour un message en retard');
  assert.equal(m.emitted.length, 1, 'pas de diffusion Socket.IO pour un message en retard');
});

test('doublon exact (vehicleId + timestamp) : rejeté par index unique, duplicates++', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  assert.equal(m.stats.duplicates, 1);
  assert.equal(m.inserted.length, 1);
  assert.equal(m.stats.accepted, 1);
});

test('message invalide : rejected++ avec raison, aucune écriture', async () => {
  const m = makeMocks();
  await m.handler(
    'transport/V1/position',
    Buffer.from(msg('V1', Date.now(), { latitude: 999 }))
  );
  assert.equal(m.stats.rejected, 1);
  assert.equal(m.inserted.length, 0);
});

test('message à plus de 24 h dans le passé : rejected++, aucune écriture', async () => {
  const m = makeMocks();
  const old = Date.now() - 25 * 3600 * 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', old)));
  assert.equal(m.stats.rejected, 1);
  assert.equal(m.inserted.length, 0);
});

test('payload non JSON : rejected++', async () => {
  const m = makeMocks();
  await m.handler('transport/V1/position', Buffer.from('pas du json'));
  assert.equal(m.stats.rejected, 1);
  assert.equal(m.stats.received, 1);
});

test('amorçage depuis Redis : si la dernière position connue en cache est plus récente, le message est reordered mais enregistré', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  m.redisStore.set(
    'vehicle:last:V1',
    JSON.stringify({ vehicleId: 'V1', timestamp: new Date(t0).toISOString() })
  );
  const tOld = t0 - 30_000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  assert.equal(m.inserted.length, 1);
  assert.equal(m.stats.reordered, 1);
  assert.equal(m.redisSets.length, 0);
  assert.equal(m.emitted.length, 0);
});

test('accepted + reordered = received - rejected - duplicates (aucune perte hors-ordre)', async () => {
  const m = makeMocks();
  const t0 = Date.now();
  // Le plus récent arrive d'abord, puis les 5 messages de la coupure (désordre)
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  for (let i = 1; i <= 5; i++) {
    await m.handler('transport/V1/position', Buffer.from(msg('V1', t0 - i * 10_000)));
  }
  assert.equal(m.stats.received, 6);
  assert.equal(m.inserted.length, 6);
  assert.equal(
    m.stats.accepted + m.stats.reordered + m.stats.duplicates + m.stats.rejected,
    m.stats.received
  );
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.reordered, 5);
});

// --- Anti-usurpation par le contenu (revue du 2026-12-10) -------------------

test('vehicleId du message ≠ vehicleId du topic : rejeté, aucune écriture ni diffusion', async () => {
  const m = makeMocks();
  // Véhicule authentifié V1 qui publie sur SON topic en se faisant passer pour V2
  await m.handler('transport/V1/position', Buffer.from(msg('V2', Date.now() - 1000)));
  assert.equal(m.stats.rejected, 1);
  assert.equal(m.stats.accepted, 0);
  assert.equal(m.inserted.length, 0, 'aucune position enregistrée pour V2');
  assert.equal(m.redisSets.length, 0);
  assert.equal(m.emitted.length, 0);
});

test('vehicleId du message = vehicleId du topic : accepté', async () => {
  const m = makeMocks();
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.rejected, 0);
});

for (const bad of [
  'transport',            // 1 segment
  'transport/V1',         // 2 segments
  'V1',                   // 1 segment, sans préfixe
  '',                     // vide
  'transport//position',  // segment véhicule vide
  'transport/V1/position/extra', // trop de segments
  'command/V1/position',  // mauvais préfixe
  'transport/V1/status',  // mauvais suffixe
]) {
  test(`topic mal formé « ${bad} » : rejeté sans exception`, async () => {
    const m = makeMocks();
    await assert.doesNotReject(() =>
      m.handler(bad, Buffer.from(msg('V1', Date.now() - 1000)))
    );
    assert.equal(m.stats.rejected, 1);
    assert.equal(m.stats.received, 1);
    assert.equal(m.inserted.length, 0);
    assert.equal(m.emitted.length, 0);
  });
}

test('vehicleIdFromTopic : extraction stricte', () => {
  assert.equal(vehicleIdFromTopic('transport/V1/position'), 'V1');
  assert.equal(vehicleIdFromTopic('transport/V1'), null);
  assert.equal(vehicleIdFromTopic(undefined), null);
  assert.equal(vehicleIdFromTopic(null), null);
});

test('invariant : accepted + reordered + duplicates + rejected = received (avec rejets de topic)', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 5000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0 - 1000)));
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  await m.handler('transport/V1/position', Buffer.from(msg('V2', t0)));
  await m.handler('transport/V1', Buffer.from(msg('V1', t0)));
  assert.equal(
    m.stats.accepted + m.stats.reordered + m.stats.duplicates + m.stats.rejected,
    m.stats.received
  );
  assert.equal(m.stats.rejected, 2);
});

// --- Concurrence (audit 2026-12-12) : sérialisation du traitement par vehicleId

test('concurrence même véhicule : deux messages lancés sans await, le plus ancien ne doit pas remplacer Redis/Socket.IO', async () => {
  const m = makeMocks();
  const tNew = Date.now() - 1000;
  const tOld = tNew - 60_000;
  // Appels non attendus : les deux handlers tournent en parallèle (await internes).
  const p1 = m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  const p2 = m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  await Promise.all([p1, p2]);
  assert.equal(m.inserted.length, 2, 'les deux positions sont archivées dans MongoDB');
  assert.equal(m.stats.accepted, 1, 'une seule position acceptée comme courante');
  assert.equal(m.stats.reordered, 1, "l'ancienne est comptée reordered");
  assert.equal(m.redisSets.length, 1, 'une seule écriture Redis');
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(
    new Date(last.timestamp).getTime(),
    tNew,
    'Redis contient toujours la position la plus récente'
  );
  const updates = m.emitted.filter((e) => e.ev === 'position:update');
  assert.equal(updates.length, 1, 'une seule diffusion Socket.IO');
  assert.equal(
    new Date(updates[0].payload.timestamp).getTime(),
    tNew,
    'la diffusion porte la position la plus récente'
  );
});

test('concurrence même véhicule, 3 messages hors ordre : Mongo garde tout, Redis finit sur le plus récent', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  // Arrivée : le plus récent d'abord, puis deux rejets de coupure (désordre).
  const stamps = [t0, t0 - 10_000, t0 - 20_000];
  await Promise.all(
    stamps.map((t) => m.handler('transport/V1/position', Buffer.from(msg('V1', t))))
  );
  assert.equal(m.inserted.length, 3, 'les 3 positions sont archivées dans MongoDB');
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.reordered, 2);
  assert.equal(m.redisSets.length, 1);
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(new Date(last.timestamp).getTime(), t0, 'Redis = position la plus récente');
  assert.equal(m.lastTsByVehicle.get('V1'), t0, 'cache lastTs = position la plus récente');
  const updates = m.emitted.filter((e) => e.ev === 'position:update');
  assert.equal(updates.length, 1);
  assert.equal(new Date(updates[0].payload.timestamp).getTime(), t0);
});

test('concurrence : ordre d\'arrivée inversé (ancien d\'abord, récent ensuite) — Redis finit quand même sur le plus récent', async () => {
  const m = makeMocks();
  const tOld = Date.now() - 60_000;
  const tNew = Date.now() - 1000;
  const p1 = m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  const p2 = m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  await Promise.all([p1, p2]);
  assert.equal(m.inserted.length, 2);
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(new Date(last.timestamp).getTime(), tNew);
  assert.equal(m.lastTsByVehicle.get('V1'), tNew);
  const updates = m.emitted.filter((e) => e.ev === 'position:update');
  assert.equal(new Date(updates[updates.length - 1].payload.timestamp).getTime(), tNew);
});

test('véhicules distincts indépendants : un traitement bloqué de V1 n\'empêche pas V2 d\'être traité', async () => {
  const m = makeMocks();
  let release;
  const gate = new Promise((res) => (release = res));
  const origInsert = m.positions.insertOne;
  m.positions.insertOne = async (doc) => {
    if (doc.vehicleId === 'V1') await gate; // V1 artificiellement ralenti
    return origInsert(doc);
  };
  const t0 = Date.now() - 1000;
  const pV1 = m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  const pV2 = m.handler('transport/V2/position', Buffer.from(msg('V2', t0)));
  await pV2; // doit se terminer SANS attendre la libération de V1
  assert.equal(m.stats.accepted, 1, 'V2 a été accepté pendant que V1 est bloqué');
  assert.ok(m.redisStore.has('vehicle:last:V2'), 'Redis V2 renseigné');
  assert.ok(!m.redisStore.has('vehicle:last:V1'), 'Redis V1 pas encore renseigné');
  release();
  await pV1;
  assert.equal(m.stats.accepted, 2);
  assert.ok(m.redisStore.has('vehicle:last:V1'));
});

test('pas de fuite mémoire : la file d\'un véhicule est supprimée une fois vide', async () => {
  const m = makeMocks();
  assert.equal(m.queues.size, 0);
  const p = m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.ok(m.queues.size <= 1, 'une seule file active pour V1');
  await p;
  assert.equal(m.queues.size, 0, 'file supprimée après traitement');
  // Plusieurs messages concurrents : idem, et une seule file pour V1 pendant le traitement
  await Promise.all(
    [0, 1, 2].map((i) =>
      m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000 - i * 1000)))
    )
  );
  assert.equal(m.queues.size, 0, 'aucune entrée conservée après le lot concurrent');
  // Deux véhicules simultanés : deux files pendant le traitement, zéro après
  await Promise.all([
    m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 500))),
    m.handler('transport/V2/position', Buffer.from(msg('V2', Date.now() - 500))),
  ]);
  assert.equal(m.queues.size, 0);
});

// --- Comptabilisation (audit 2026-12-12, intervention 2) ---------------------
// Invariant visé : received = accepted + reordered + duplicates + rejected + errors
// Chaque message reçu aboutit à UNE SEULE catégorie terminale.

const INVARIANT = (m) =>
  m.stats.accepted +
  m.stats.reordered +
  m.stats.duplicates +
  m.stats.rejected +
  m.stats.errors +
  (m.stats.conflicts || 0);

test('erreur d\'insertion MongoDB (hors 11000) : errors++, message NON persisté, invariant respecté', async () => {
  const m = makeMocks();
  m.positions.insertOne = async () => {
    throw new Error('connexion Mongo perdue');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.stats.received, 1);
  assert.equal(m.stats.errors, 1);
  assert.equal(m.stats.accepted, 0);
  assert.equal(m.inserted.length, 0, 'rien de persisté');
  assert.equal(m.redisSets.length, 0);
  assert.equal(m.emitted.length, 0);
  assert.equal(INVARIANT(m), m.stats.received, 'invariant : une seule catégorie terminale');
});

test('erreur d\'écriture Redis APRÈS insert Mongo réussi : le message reste accepted (persisté), tracé dans diffusionErrors, PAS dans errors', async () => {
  const m = makeMocks();
  m.redis.set = async () => {
    throw new Error('Redis down');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.inserted.length, 1, 'le message EST enregistré dans MongoDB');
  assert.equal(m.stats.accepted, 1, 'classé accepted : persisté et plus récent');
  assert.equal(m.stats.errors, 0, 'pas de double comptage accepted + errors');
  assert.equal(m.stats.diffusionErrors, 1, 'l\'échec de diffusion est tracé à part');
  assert.equal(m.emitted.length, 1, 'l\'émission Socket.IO a quand même eu lieu');
  assert.equal(INVARIANT(m), m.stats.received, 'invariant respecté malgré l\'erreur Redis');
});

test('erreur de lecture Redis à l\'amorçage : repli lastTs=0, message traité une seule fois, seedErrors hors invariant', async () => {
  const m = makeMocks();
  m.redis.get = async () => {
    throw new Error('Redis down');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.stats.seedErrors, 1, 'incident de lecture tracé à part');
  assert.equal(m.stats.accepted, 1, 'le message est quand même accepté (persisté)');
  assert.equal(m.stats.errors, 0);
  assert.equal(m.inserted.length, 1);
  assert.equal(m.redisSets.length, 1, 'l\'écriture Redis fonctionne toujours');
  assert.equal(INVARIANT(m), m.stats.received);
});

test('erreur d\'émission Socket.IO : le message reste accepted, diffusionErrors++, invariant respecté', async () => {
  const m = makeMocks();
  m.io.emit = () => {
    throw new Error('Socket.IO down');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.inserted.length, 1, 'persisté dans Mongo');
  assert.equal(m.redisSets.length, 1, 'écrit dans Redis');
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.errors, 0, 'pas de double comptage');
  assert.equal(m.stats.diffusionErrors, 1);
  assert.equal(INVARIANT(m), m.stats.received);
});

test('plusieurs messages concurrents avec une erreur : invariant global respecté et la file du véhicule survit à l\'erreur', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  let calls = 0;
  const origInsert = m.positions.insertOne;
  m.positions.insertOne = async (doc) => {
    calls++;
    if (calls === 2) throw new Error('Mongo down'); // seul le 2e insert échoue
    return origInsert(doc);
  };
  await Promise.all([
    m.handler('transport/V1/position', Buffer.from(msg('V1', t0))),
    m.handler('transport/V1/position', Buffer.from(msg('V1', t0 - 1000))),
    m.handler('transport/V1/position', Buffer.from(msg('V1', t0 - 2000))),
  ]);
  assert.equal(m.stats.received, 3);
  assert.equal(m.stats.errors, 1);
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.reordered, 1);
  assert.equal(m.inserted.length, 2, 'les 2 autres messages sont persistés malgré l\'erreur');
  assert.equal(INVARIANT(m), m.stats.received, 'invariant : chaque message compté une fois');
  assert.equal(m.queues.size, 0, 'file nettoyée après les erreurs');
  // La file fonctionne toujours après une erreur : un nouveau message est traité normalement
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0 + 1000)));
  assert.equal(m.stats.accepted, 2, 'traitement ultérieur OK après l\'erreur');
  assert.equal(INVARIANT(m), m.stats.received);
});

// --- Amorçage de la référence chronologique depuis MongoDB (intervention 3)
// Ordre : amorçage (Redis puis max Mongo) AVANT insert du message courant.

test('amorçage : Redis vide + historique Mongo → le max(timestamp) est retrouvé comme référence', async () => {
  const m = makeMocks();
  const t1 = Date.now() - 3600_000;
  const t2 = Date.now() - 1800_000; // max de l'historique
  m.seedMongo('V1', t1);
  m.seedMongo('V1', t2);
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t1 - 60_000)));
  assert.equal(m.lastTsByVehicle.get('V1'), t2, 'référence = max Mongo, pas 0');
  assert.equal(m.stats.reordered, 1);
  assert.equal(m.stats.accepted, 0);
  assert.equal(m.redisSets.length, 0, 'pas d\'écriture Redis pour un message en retard');
  assert.equal(INVARIANT(m), m.stats.received);
});

test('amorçage : Redis expiré (vide) + historique Mongo → aucune régression chronologique', async () => {
  const m = makeMocks();
  const tMax = Date.now() - 60_000;
  m.seedMongo('V1', tMax - 120_000);
  m.seedMongo('V1', tMax);
  const tOld = Date.now() - 30 * 60_000; // 30 min dans le passé (< 24 h donc valide)
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  assert.equal(m.stats.accepted, 0, 'l\'ancien message n\'est PAS accepté comme courant');
  assert.equal(m.stats.reordered, 1);
  assert.equal(m.inserted.length, 3, 'archivé dans Mongo quand même');
  assert.ok(!m.redisStore.has('vehicle:last:V1'), 'Redis non pollué par une position ancienne');
});

test('amorçage : Redis a une position PLUS RÉCENTE que Mongo → la référence Redis prime', async () => {
  const m = makeMocks();
  const tMongo = Date.now() - 3600_000;
  m.seedMongo('V1', tMongo);
  const tRedis = Date.now() - 60_000; // plus récent que le max Mongo
  m.redisStore.set(
    'vehicle:last:V1',
    JSON.stringify({ vehicleId: 'V1', timestamp: new Date(tRedis).toISOString() })
  );
  const tMid = Math.floor((tMongo + tRedis) / 2); // entre les deux
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tMid)));
  assert.equal(m.lastTsByVehicle.get('V1'), tRedis, 'référence Redis conservée (pas remplacée par le max Mongo plus ancien)');
  assert.equal(m.stats.accepted, 0);
  assert.equal(m.stats.reordered, 1, 'un message entre max-Mongo et Redis n\'est pas accepté');
  assert.equal(m.redisSets.length, 0);
});

test('amorçage : nouveau message PLUS RÉCENT que l\'historique Mongo → accepté, devient la position courante', async () => {
  const m = makeMocks();
  const tMax = Date.now() - 60_000;
  m.seedMongo('V1', tMax);
  const tNew = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.lastTsByVehicle.get('V1'), tNew);
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(new Date(last.timestamp).getTime(), tNew, 'Redis = nouvelle position courante');
  assert.equal(m.emitted.filter((e) => e.ev === 'position:update').length, 1);
});

test('amorçage : nouveau message PLUS ANCIEN que l\'historique → archivé dans Mongo, classé reordered, pas de Redis/Socket.IO', async () => {
  const m = makeMocks();
  const tMax = Date.now() - 60_000;
  m.seedMongo('V1', tMax - 10_000);
  m.seedMongo('V1', tMax);
  const tOld = tMax - 60_000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  assert.equal(m.inserted.length, 3, 'le message en retard est quand même archivé');
  assert.equal(m.stats.reordered, 1);
  assert.equal(m.stats.accepted, 0);
  assert.equal(m.redisSets.length, 0);
  assert.equal(m.emitted.length, 0);
});

test('amorçage + concurrence : 2 messages concurrents avec historique Mongo → Redis garde le plus récent', async () => {
  const m = makeMocks();
  const tMax = Date.now() - 120_000;
  m.seedMongo('V1', tMax);
  const tOld = tMax - 1000; // plus ancien que l'historique
  const tNew = Date.now() - 1000; // plus récent que tout
  const p1 = m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  const p2 = m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  await Promise.all([p1, p2]);
  assert.equal(m.inserted.length, 3, 'les deux messages archivés');
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.reordered, 1);
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(new Date(last.timestamp).getTime(), tNew, 'Redis = le plus récent');
  assert.equal(m.lastTsByVehicle.get('V1'), tNew);
  assert.equal(m.emitted.filter((e) => e.ev === 'position:update').length, 1);
});

test('amorçage : Mongo vide pour le véhicule → le premier message valide devient la position courante', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.lastTsByVehicle.get('V1'), t0);
  assert.equal(m.redisSets.length, 1);
  assert.ok(m.redisStore.has('vehicle:last:V1'));
});

test('amorçage : erreur de lecture Mongo (Redis vide) → PAS de repli silencieux sur 0, incident signalé, amorçage retenté ensuite', async () => {
  const m = makeMocks();
  m.seedMongo('V1', Date.now() - 60_000); // un historique existe
  const origFind = m.positions.find;
  m.positions.find = () => ({
    sort: () => ({
      limit: () => ({
        toArray: async () => {
          throw new Error('Mongo read down');
        },
      }),
    }),
  });
  const tOld = Date.now() - 30 * 60_000; // ancien : serait accepté si lastTs retombait à 0
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  assert.equal(m.stats.accepted, 0, 'aucun repli silencieux sur 0');
  assert.equal(m.stats.errors, 1, 'incident signalé via la catégorie terminale errors');
  assert.equal(m.stats.seedErrors, 1, 'incident aussi tracé dans seedErrors');
  assert.equal(m.inserted.length, 2, 'le message est quand même archivé dans Mongo');
  assert.equal(m.redisSets.length, 0, 'Redis non mis à jour sans référence fiable');
  assert.equal(m.emitted.length, 0);
  assert.equal(INVARIANT(m), m.stats.received);
  assert.equal(m.lastTsByVehicle.has('V1'), false, 'amorçage non mis en cache : sera réessayé');
  // Au message suivant, si Mongo remarche : l'amorçage réussit et le traitement repart
  m.positions.find = origFind;
  const tNew = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  assert.equal(m.stats.accepted, 1, 'amorçage réussi au réessai, message récent accepté');
  assert.equal(m.lastTsByVehicle.get('V1'), tNew);
  assert.equal(m.stats.errors, 1, 'l\'erreur précédente reste comptabilisée une seule fois');
  assert.equal(INVARIANT(m), m.stats.received);
});

// --- Vérification complémentaire de l'amorçage (intervention 3 bis) --------
// Référence = max(timestamp Redis, max(timestamp MongoDB)) : les DEUX sources
// sont toujours comparées, car Redis (cache, TTL 12 h, écrit uniquement sur
// les positions acceptées) peut être valide mais PLUS ANCIEN que l'historique.

test('amorçage : Redis valide mais PLUS ANCIEN que le max Mongo → référence = max Mongo ; un message intermédiaire (12:04) est archivé mais reordered', async () => {
  const m = makeMocks();
  const tMongo = Date.now() - 60_000; // "12:05" dans Mongo
  const tRedis = tMongo - 120_000; // "12:03" dans Redis (en retard)
  m.seedMongo('V1', tMongo);
  m.redisStore.set(
    'vehicle:last:V1',
    JSON.stringify({ vehicleId: 'V1', timestamp: new Date(tRedis).toISOString() })
  );
  const tMid = tRedis + 60_000; // "12:04" : entre les deux
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tMid)));
  assert.equal(m.lastTsByVehicle.get('V1'), tMongo, 'référence = max(Redis, Mongo) = Mongo ici');
  assert.equal(m.stats.accepted, 0, '12:04 ne doit PAS devenir la position courante');
  assert.equal(m.stats.reordered, 1, 'mais classé reordered');
  assert.equal(m.inserted.length, 2, '12:04 est quand même archivé dans Mongo');
  assert.equal(m.redisSets.length, 0, 'Redis non mis à jour');
  assert.equal(m.emitted.length, 0, 'pas de diffusion Socket.IO');
  assert.equal(INVARIANT(m), m.stats.received);
});

test('amorçage : message plus récent que Redis ET Mongo → accepté et devient la position courante', async () => {
  const m = makeMocks();
  const tMongo = Date.now() - 120_000;
  const tRedis = Date.now() - 60_000;
  m.seedMongo('V1', tMongo);
  m.redisStore.set(
    'vehicle:last:V1',
    JSON.stringify({ vehicleId: 'V1', timestamp: new Date(tRedis).toISOString() })
  );
  const tNew = Date.now() - 1000; // plus récent que les deux sources
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.lastTsByVehicle.get('V1'), tNew);
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(new Date(last.timestamp).getTime(), tNew, 'Redis = nouvelle position courante');
  assert.equal(m.emitted.filter((e) => e.ev === 'position:update').length, 1);
});

test('amorçage : panne de lecture Mongo alors que Redis est valide → Redis potentiellement obsolète NON retenu comme fiable (signalé, aucune acceptation)', async () => {
  const m = makeMocks();
  const tRedis = Date.now() - 60_000;
  m.seedMongo('V1', Date.now() - 30_000); // Mongo a en réalité une position plus récente que Redis
  m.redisStore.set(
    'vehicle:last:V1',
    JSON.stringify({ vehicleId: 'V1', timestamp: new Date(tRedis).toISOString() })
  );
  const origFind = m.positions.find;
  m.positions.find = () => ({
    sort: () => ({
      limit: () => ({
        toArray: async () => {
          throw new Error('Mongo down');
        },
      }),
    }),
  });
  const tMid = tRedis + 20_000; // > Redis, mais unverifiable vs Mongo (et distinct du seed)
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tMid)));
  assert.equal(m.stats.accepted, 0, 'pas d\'acceptation sans vérification Mongo');
  assert.equal(m.stats.errors, 1, 'classé errors (amorçage non fiable)');
  assert.equal(m.stats.seedErrors, 1, 'panne Mongo signalée');
  assert.equal(m.inserted.length, 2, 'le message est quand même archivé');
  assert.equal(m.redisSets.length, 0, 'Redis non mis à jour');
  assert.equal(m.emitted.length, 0);
  assert.equal(m.lastTsByVehicle.has('V1'), false, 'amorçage non mis en cache : réessayé ensuite');
  assert.equal(INVARIANT(m), m.stats.received);
  // Mongo revient : amorçage au max(Redis, Mongo), puis un message plus récent est accepté
  m.positions.find = origFind;
  const tNew = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  assert.equal(m.lastTsByVehicle.get('V1'), tNew, 'max(Redis, Mongo) puis tNew > max → accepté');
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.errors, 1, 'l\'erreur précédente reste comptée une seule fois');
  assert.equal(INVARIANT(m), m.stats.received);
});

test('amorçage : Redis et MongoDB tous deux vides → référence 0, premier message valide accepté, aucun incident signalé', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0)));
  assert.equal(m.stats.seedErrors, 0, 'les deux sources répondent (vides) : pas d\'incident');
  assert.equal(m.lastTsByVehicle.get('V1'), t0);
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.redisSets.length, 1);
  assert.equal(INVARIANT(m), m.stats.received);
});

test('amorçage : Redis PLUS RÉCENT que Mongo → max = Redis ; un message intermédiaire est reordered, un plus récent est accepté', async () => {
  const m = makeMocks();
  const tMongo = Date.now() - 3600_000;
  const tRedis = Date.now() - 60_000; // plus récent que Mongo
  m.seedMongo('V1', tMongo);
  m.redisStore.set(
    'vehicle:last:V1',
    JSON.stringify({ vehicleId: 'V1', timestamp: new Date(tRedis).toISOString() })
  );
  const tMid = Math.floor((tMongo + tRedis) / 2); // entre Mongo-max et Redis
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tMid)));
  assert.equal(m.lastTsByVehicle.get('V1'), tRedis, 'max = Redis (le plus récent des deux)');
  assert.equal(m.stats.reordered, 1, 'l\'intermédiaire est reordered, pas accepté');
  assert.equal(m.stats.accepted, 0);
  const tNew = Date.now() - 1000; // plus récent que les deux
  await m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  assert.equal(m.stats.accepted, 1, 'le plus récent des trois est accepté');
  assert.equal(m.lastTsByVehicle.get('V1'), tNew);
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(new Date(last.timestamp).getTime(), tNew);
});

// --- Intégration inbox SQLite (intervention 6B) -----------------------------
// L'inbox utilisée est une VRAIE base SQLite :memory: (aucun broker/Mongo réel).

test('6B valide : append inbox AVANT traitement, entrée done après insert Mongo OK', async () => {
  const m = makeMocks();
  const order = [];
  const origAppend = m.inbox.append.bind(m.inbox);
  m.inbox.append = (args) => {
    order.push('append');
    return origAppend(args);
  };
  const origInsert = m.positions.insertOne;
  m.positions.insertOne = async (doc) => {
    order.push('insert');
    return origInsert(doc);
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.deepEqual(order, ['append', 'insert'], 'append durable avant insert Mongo');
  assert.deepEqual(m.inbox.countsByStatus(), { done: 1 }, 'entrée done après persistance');
  assert.equal(m.stats.accepted, 1);
  assert.equal(INVARIANT(m), m.stats.received);
});

test('6B invalide : aucun append, rejected++, pas de ligne inbox', async () => {
  const m = makeMocks();
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now(), { latitude: 999 })));
  assert.equal(m.stats.rejected, 1);
  assert.deepEqual(m.inbox.countsByStatus(), {}, 'aucune entrée SQLite pour un message invalide');
  assert.equal(m.inserted.length, 0);
});

test('6B Redis en panne APRÈS Mongo OK : entrée toujours done, seul diffusionErrors++', async () => {
  const m = makeMocks();
  m.redis.set = async () => {
    throw new Error('redis down');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.inserted.length, 1, 'persisté dans Mongo');
  assert.deepEqual(m.inbox.countsByStatus(), { done: 1 }, 'done : la persistance Mongo a réussi');
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.errors, 0);
  assert.equal(m.stats.diffusionErrors, 1);
});

test('6B Mongo indisponible : entrée pending avec attempts/next_retry_at/last_error, errors++', async () => {
  const m = makeMocks();
  m.positions.insertOne = async () => {
    throw new Error('mongo down');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.stats.errors, 1);
  assert.equal(m.inserted.length, 0);
  const rows = m.inbox.pending(10);
  assert.equal(rows.length, 1, 'entrée conservée en pending (jamais abandonnée)');
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].attempts, 1);
  assert.ok(rows[0].next_retry_at > Date.now(), 'backoff renseigné');
  assert.match(rows[0].last_error, /mongo down/);
  assert.equal(INVARIANT(m), m.stats.received);
});

test('6B retry réussi après panne Mongo : passage à done SANS double comptage', async () => {
  const m = makeMocks();
  let fail = true;
  const orig = m.positions.insertOne;
  m.positions.insertOne = async (doc) => {
    if (fail) throw new Error('mongo down');
    return orig(doc);
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.stats.errors, 1);
  assert.equal(m.inbox.pending(10).length, 1);
  fail = false;
  const n = await m.handler.retryPending({ force: true });
  assert.equal(n, 1, 'une entrée réenfilée via la file du véhicule');
  assert.deepEqual(m.inbox.countsByStatus(), { done: 1 }, 'entrée passée à done');
  assert.equal(m.stats.errors, 1, 'PAS de double comptage');
  assert.equal(m.stats.accepted, 0, 'le rejeu ne recompte pas de catégorie terminale');
  assert.equal(INVARIANT(m), m.stats.received, 'invariant par session respecté');
});

test('6B backoff plafonné à 60 s et entrée jamais abandonnée', async () => {
  const m = makeMocks();
  m.positions.insertOne = async () => {
    throw new Error('mongo down');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  for (let i = 0; i < 8; i++) await m.handler.retryPending({ force: true });
  const row = m.inbox.pending(10)[0];
  assert.ok(row.attempts >= 8, 'attempts incrémentés à chaque retry');
  assert.ok(row.next_retry_at - Date.now() <= 61_000, 'backoff plafonné à 60 s');
  assert.equal(m.stats.errors, 1, 'une seule catégorie terminale malgré les retries');
  assert.equal(INVARIANT(m), m.stats.received);
});

test('6B 11000 avec document existant STRICTEMENT IDENTIQUE : done + duplicates++', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0))); // inséré
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0))); // 11000, doc identique
  assert.equal(m.stats.duplicates, 1);
  assert.equal(m.stats.conflicts, 0);
  assert.deepEqual(m.inbox.countsByStatus(), { done: 2 }, 'les deux entrées done');
  assert.equal(INVARIANT(m), m.stats.received);
});

test('6B 11000 avec document existant DIFFÉRENT : conflict + conflicts++, trace conservée, PAS un doublon', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  m.seedMongo('V1', t0); // doc existant : coords [-4.0266, 5.3364], speed 0
  // même (vehicleId, timestamp) mais contenu différent :
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0, { latitude: 5.5, speed: 12 })));
  assert.equal(m.stats.conflicts, 1);
  assert.equal(m.stats.duplicates, 0, 'jamais traité silencieusement comme doublon');
  const rows = m.inbox.queryRaw('SELECT status, last_error FROM inbox');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'conflict', 'état terminal conflict, non supprimé');
  assert.match(rows[0].last_error, /conflit/);
  assert.equal(INVARIANT(m), m.stats.received, 'invariant étendu avec conflicts');
});

test('6B 11000 avec lecture du document existant IMPOSSIBLE : pending + retry, errors++', async () => {
  const m = makeMocks();
  const t0 = Date.now() - 1000;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0))); // doc inséré
  m.positions.findOne = async () => {
    throw new Error('mongo read down');
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', t0))); // 11000, lecture KO
  assert.equal(m.stats.errors, 1);
  assert.equal(m.stats.duplicates, 0);
  const rows = m.inbox.pending(10);
  assert.equal(rows.length, 1, 'entrée conservée en pending pour retry (on ne suppose pas l\'identité)');
  assert.equal(rows[0].attempts, 1);
  assert.equal(INVARIANT(m), m.stats.received);
});

test('6B SQLITE_FULL à l\'append : état dégradé explicite (inboxErrors++), errors++, AUCUNE fausse conservation', async () => {
  const m = makeMocks();
  const origAppend = m.inbox.append.bind(m.inbox);
  m.inbox.append = () => {
    throw new InboxError('disk full', { errcode: 13, sqlCode: 'SQLITE_FULL', degraded: true });
  };
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000)));
  assert.equal(m.stats.inboxErrors, 1, 'diagnostic état dégradé');
  assert.equal(m.stats.errors, 1, 'catégorie terminale errors : message NON conservé durablement');
  assert.equal(m.stats.accepted, 0, 'jamais accepté');
  assert.equal(m.inserted.length, 0, 'pas envoyé dans le traitement normal');
  assert.equal(m.redisSets.length, 0);
  assert.equal(m.emitted.length, 0);
  assert.deepEqual(m.inbox.countsByStatus(), {}, 'aucune entrée créée : rien de présenté comme durable');
  // reprise après "libération" :
  m.inbox.append = origAppend;
  await m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 500)));
  assert.equal(m.stats.accepted, 1);
  assert.deepEqual(m.inbox.countsByStatus(), { done: 1 });
  assert.equal(INVARIANT(m), m.stats.received);
});

test('6B deux messages même véhicule : ordre d\'arrivée préservé (ids inbox), Redis = le plus récent', async () => {
  const m = makeMocks();
  const tNew = Date.now() - 1000;
  const tOld = tNew - 60_000;
  const p1 = m.handler('transport/V1/position', Buffer.from(msg('V1', tNew)));
  const p2 = m.handler('transport/V1/position', Buffer.from(msg('V1', tOld)));
  await Promise.all([p1, p2]);
  const ids = m.inbox.queryRaw('SELECT id FROM inbox ORDER BY id').map((r) => r.id);
  assert.equal(ids.length, 2, 'deux réceptions = deux lignes, ordre d\'arrivée');
  const last = JSON.parse(m.redisStore.get('vehicle:last:V1'));
  assert.equal(new Date(last.timestamp).getTime(), tNew, 'Redis = le plus récent');
  assert.deepEqual(m.inbox.countsByStatus(), { done: 2 });
  assert.equal(m.stats.accepted, 1);
  assert.equal(m.stats.reordered, 1);
});

test('6B deux véhicules distincts : traitements indépendants, entrées inbox séparées', async () => {
  const m = makeMocks();
  await Promise.all([
    m.handler('transport/V1/position', Buffer.from(msg('V1', Date.now() - 1000))),
    m.handler('transport/V2/position', Buffer.from(msg('V2', Date.now() - 1000))),
  ]);
  assert.equal(m.stats.accepted, 2);
  const rows = m.inbox.queryRaw('SELECT vehicle_id, status FROM inbox ORDER BY id');
  assert.deepEqual(
    rows.map((r) => `${r.vehicle_id}:${r.status}`),
    ['V1:done', 'V2:done']
  );
});
