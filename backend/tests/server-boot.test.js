import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { boot } from '../server.js';
import { openInbox } from '../inbox/sqlite-inbox.js';

// =============================================================================
// Tests du démarrage (intervention 6C) — dépendances simulées :
// Mongo, Redis, publisher MQTT et client MQTT sont des fakes ; l'inbox SQLite
// est RÉELLE mais sur fichier temporaire. Aucun broker ni MongoDB réel.
// =============================================================================

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-test-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  return dir;
}

const posMsg = (marker, ts) =>
  JSON.stringify({
    vehicleId: 'V1',
    latitude: 5.3364,
    longitude: -4.0266,
    timestamp: new Date(ts).toISOString(),
    speed: 10,
    marker,
  });

// Pré-remplit une inbox fichier avec des entrées (dont éventuellement une en processing).
function seedInbox(file, rows) {
  const inbox = openInbox(file);
  const ids = rows.map((r) =>
    inbox.append({ topic: 'transport/V1/position', payload: posMsg(r.marker, r.ts), vehicleId: 'V1' }).id
  );
  const pi = rows.findIndex((r) => r.processing);
  if (pi >= 0) inbox.markProcessing(ids[pi]);
  inbox.close();
  return ids;
}

function makeFakes(dir, { logs }) {
  const inserts = [];
  const state = { insertBehavior: async (doc) => { inserts.push(new Date(doc.timestamp).getTime()); } };
  const positionsFake = {
    insertOne: async (doc) => state.insertBehavior(doc),
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
    findOne: async () => null,
  };
  const dbFake = { collection: () => positionsFake };
  const redisFake = { get: async () => null, set: async () => 'OK', del: async () => 1, on: () => {} };
  const publisherFake = { publish: async () => {}, client: { end() {} } };
  const connectClient = (url, opts) => {
    logs.push('connectClient');
    const c = new EventEmitter();
    c.subscribe = async () => {};
    c.end = () => { logs.push('client.end'); };
    return c;
  };
  const env = {
    PORT: '0',
    SOCKET_CORS_ORIGIN: 'true',
    INBOX_PATH: path.join(dir, 'inbox.sqlite'),
  };
  return {
    env,
    inserts,
    state,
    fakes: {
      connectMongoFn: async () => dbFake,
      createRedisFn: () => redisFake,
      createPublisherFn: () => publisherFake,
      connectClient,
      registerSignals: false,
      exitFn: () => { logs.push('exit'); },
      logFn: (m) => logs.push(m),
    },
  };
}

async function cleanup(h) {
  try { clearInterval(h.statusTimer); } catch {}
  try { if (h.subscriber.retryTimer) clearInterval(h.subscriber.retryTimer); } catch {}
  try { h.subscriber.client.end(true); } catch {}
  try { await new Promise((r) => h.io.close(r)); } catch {}
  try { await new Promise((r) => h.server.close(r)); } catch {}
}

test('boot nominal : ordre Mongo → inbox ouverte+vérifiée → rejeu planifié → client MQTT → HTTP ; entrées rejouées dans l\'ordre des id', async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const { env, inserts, fakes } = makeFakes(dir, { logs });
  const t0 = Date.now() - 60_000;
  const ids = seedInbox(env.INBOX_PATH, [
    { marker: 'n1', ts: t0, processing: true }, // crash simulé en processing
    { marker: 'n2', ts: t0 + 1000 },
  ]);

  const h = await boot({ env, ...fakes });
  t.after(() => cleanup(h));

  // ordre des étapes dans les logs
  const idx = (s) => logs.findIndex((l) => l.includes(s));
  assert.ok(idx('[mongo] connecté') >= 0, 'mongo d\'abord');
  assert.ok(idx('[inbox] ouverte') > idx('[mongo] connecté'), 'inbox après Mongo');
  assert.ok(idx('rejeu initial planifié') > idx('[inbox] ouverte'), 'rejeu après ouverture inbox');
  assert.ok(idx('connectClient') > idx('rejeu initial planifié'), 'client MQTT créé APRÈS planification du rejeu');
  assert.ok(h.server.listening, 'HTTP écoute');

  // les 2 entrées (dont celle en processing) ont été rejouées dans l'ordre des id
  assert.deepEqual(inserts, [t0, t0 + 1000], 'ordre croissant des id (timestamps)');
  assert.deepEqual(h.inbox.countsByStatus(), { done: 2 }, 'resetProcessing + rejeu : tout est done');

  // le rejeu ne compte PAS dans les compteurs de livraison (invariant par session)
  assert.equal(h.subscriber.stats.received, 0, 'rejeu au boot : received non incrémenté');
  assert.equal(h.subscriber.stats.accepted, 0, 'rejeu au boot : aucune catégorie terminale recomptée');
  assert.equal(ids.length, 2);
});

test('Mongo indisponible au démarrage : boot échoue AVANT inbox et MQTT', async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const { env, fakes } = makeFakes(dir, { logs });
  let inboxOpened = false;
  await assert.rejects(
    boot({
      env,
      ...fakes,
      connectMongoFn: async () => { throw new Error('mongo down'); },
      openInboxFn: () => { inboxOpened = true; return openInbox(env.INBOX_PATH); },
    }),
    /mongo down/
  );
  assert.equal(inboxOpened, false, 'inbox non ouverte si Mongo KO');
  assert.equal(logs.includes('connectClient'), false, 'client MQTT jamais créé');
});

test('ouverture inbox impossible : erreur FATALE explicite, AUCUN mode legacy silencieux', async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const { env, fakes } = makeFakes(dir, { logs });
  await assert.rejects(
    boot({
      env,
      ...fakes,
      openInboxFn: () => { const e = new Error('SQLITE_CORRUPT'); e.sqlCode = 'SQLITE_CORRUPT'; throw e; },
    }),
    /FATALE|pas de mode legacy/
  );
  assert.equal(logs.includes('connectClient'), false, 'pas de démarrage MQTT sans inbox');
});

test('PRAGMA non conformes (base :memory:) : boot refuse de démarrer', async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const { env, fakes } = makeFakes(dir, { logs });
  await assert.rejects(
    boot({ env, ...fakes, openInboxFn: () => openInbox(':memory:') }), // journal_mode=memory ≠ wal
    /PRAGMA inattendus|FATALE/
  );
  assert.equal(logs.includes('connectClient'), false);
});

test('anti-double-planification : rejeu boot + 2 retryPending simultanés => une seule exécution par entrée', async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const { env, inserts, state, fakes } = makeFakes(dir, { logs });
  const t0 = Date.now() - 60_000;
  seedInbox(env.INBOX_PATH, [{ marker: 'block', ts: t0 }]);

  // pendant le boot, l'insert échoue -> l'entrée revient en pending
  state.insertBehavior = async () => { throw new Error('mongo down'); };
  const h = await boot({ env, ...fakes });
  t.after(() => cleanup(h));
  assert.equal(h.inbox.pending(10).length, 1, 'entrée restée pending après échec au boot');

  // insert bloqué sur une porte : la 1ʳᵉ planification est en cours
  let release;
  const gate = new Promise((r) => (release = r));
  let insertCalls = 0;
  state.insertBehavior = async (doc) => { insertCalls++; await gate; inserts.push(new Date(doc.timestamp).getTime()); };

  const p1 = h.subscriber.retryPending({ force: true }); // planifie l'entrée
  const n2 = await h.subscriber.retryPending({ force: true }); // même entrée : ignorée
  assert.equal(n2, 0, 'entrée déjà planifiée : pas de double planification');
  assert.equal(insertCalls, 1, 'une seule exécution en cours');
  release();
  await p1;
  assert.deepEqual(h.inbox.countsByStatus(), { done: 1 }, 'entrée finalement done');
  assert.equal(h.subscriber.stats.received, 0, 'toujours pas de double comptage (session)');
});

test('next_retry_at futur respecté en session (timer) : pas de rejeu prématuré', async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const { env, inserts, fakes } = makeFakes(dir, { logs });
  const h = await boot({ env, ...fakes });
  t.after(() => cleanup(h));

  // entrée pending avec prochain essai dans 1 h
  const { id } = h.inbox.append({ topic: 'transport/V1/position', payload: posMsg('futur', Date.now() - 1000), vehicleId: 'V1' });
  h.inbox.markProcessing(id);
  h.inbox.retry(id, { error: new Error('mongo down'), nextRetryAt: Date.now() + 3600_000 });

  const n = await h.subscriber.retryPending(); // sans force : respecte next_retry_at
  assert.equal(n, 0, 'entrée non rejouée avant next_retry_at');
  assert.equal(inserts.length, 0, 'aucun insert');
  assert.equal(h.inbox.pending(10).length, 1, 'toujours pending');
});

test('arrêt propre : stop MQTT + stop planification + traitements en cours laissés finir + inbox checkpointée, entrées pending CONSERVÉES', async (t) => {
  const dir = makeTempDir(t);
  const logs = [];
  const { env, fakes, state } = makeFakes(dir, { logs });
  const t0 = Date.now() - 60_000;
  seedInbox(env.INBOX_PATH, [{ marker: 'stuck', ts: t0 }]);
  state.insertBehavior = async () => { throw new Error('mongo down'); }; // reste pending

  const h = await boot({ env, ...fakes });
  t.after(() => cleanup(h));
  assert.equal(h.inbox.pending(10).length, 1);

  await h.shutdown();

  assert.ok(logs.includes('client.end'), 'réceptions MQTT arrêtées');
  assert.ok(logs.includes('[serveur] arrêt en cours...'));
  assert.equal(await h.subscriber.retryPending({ force: true }), 0, 'plus aucune planification après arrêt');
  assert.throws(() => h.inbox.queryRaw('SELECT 1'), /fermée/, 'inbox fermée proprement (checkpoint WAL)');

  // les entrées non terminées sont TOUJOURS là après réouverture (jamais supprimées)
  const reopened = openInbox(env.INBOX_PATH);
  try {
    const rows = reopened.pending(10);
    assert.equal(rows.length, 1, 'entrée pending conservée après arrêt');
    assert.equal(reopened.countsByStatus().pending, 1);
  } finally {
    reopened.close();
  }
});
