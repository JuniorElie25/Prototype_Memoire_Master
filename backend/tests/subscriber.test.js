import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageHandler } from '../mqtt/subscriber.js';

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
    lastActivity: null,
  };
  const lastTsByVehicle = new Map();
  const vehiclesById = { V1: { id: 'V1', line: 'L1', label: 'Bus 1' } };
  const handler = createMessageHandler({
    positions,
    redis,
    io,
    stats,
    log: () => {},
    lastTsByVehicle,
    vehiclesById,
  });
  return { handler, stats, inserted, redisStore, redisSets, emitted, lastTsByVehicle };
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
