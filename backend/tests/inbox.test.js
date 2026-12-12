import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openInbox, hashContent, sqlErrorName, InboxError } from '../inbox/sqlite-inbox.js';

// Dossier temporaire unique par test, nettoyé même en cas d'échec.
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-test-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* nettoyage best-effort */ }
  });
  return dir;
}

const sample = (over = {}) => ({
  topic: 'transport/V1/position',
  payload: JSON.stringify({ vehicleId: 'V1', latitude: 5.3364, longitude: -4.0266, timestamp: new Date().toISOString(), ...over }),
  mqttMessageId: 42,
  vehicleId: 'V1',
});

test('schéma créé + PRAGMA activés et relus (base fichier, WAL)', (t) => {
  const dir = makeTempDir(t);
  const inbox = openInbox(path.join(dir, 'inbox.sqlite'));
  try {
    assert.equal(inbox.pragmas.journalMode, 'wal', 'journal_mode=WAL actif sur fichier');
    assert.equal(inbox.pragmas.synchronous, 2, 'synchronous=FULL (2)');
    assert.equal(inbox.pragmas.busyTimeout, 5000, 'busy_timeout=5000');
    // table + index présents dans sqlite_master
    const objs = inbox.queryRaw(
      "SELECT type, name FROM sqlite_master WHERE name LIKE 'inbox%' OR name LIKE 'idx_inbox%' ORDER BY name"
    );
    const names = objs.map((r) => `${r.type}:${r.name}`);
    assert.ok(names.includes('table:inbox'), 'table inbox créée');
    assert.ok(names.includes('index:idx_inbox_status'));
    assert.ok(names.includes('index:idx_inbox_vehicle'));
    assert.ok(names.includes('index:idx_inbox_hash'), 'index hash NON unique (diagnostic)');
    assert.ok(!names.some((n) => n.includes('sqlite_autoindex')), 'aucun index UNIQUE implicite sur content_hash');
    assert.deepEqual(inbox.countsByStatus(), {}, 'inbox vide au départ');
    assert.deepEqual(inbox.integrityCheck(), ['ok'], 'integrity_check ok');
  } finally {
    inbox.close();
  }
});

test('PRAGMA sur :memory: : synchronous=FULL et busy_timeout relus (journal_mode=memory, attendu)', () => {
  const inbox = openInbox(':memory:');
  try {
    assert.equal(inbox.pragmas.synchronous, 2);
    assert.equal(inbox.pragmas.busyTimeout, 5000);
    assert.equal(inbox.pragmas.journalMode, 'memory', ':memory: ne peut pas être en WAL');
  } finally {
    inbox.close();
  }
});

test('deux réceptions identiques => deux lignes distinctes, hash identique NON bloquant', (t) => {
  const dir = makeTempDir(t);
  const inbox = openInbox(path.join(dir, 'inbox.sqlite'));
  try {
    const s = sample();
    const a = inbox.append(s);
    const b = inbox.append(s); // contenu strictement identique
    assert.notEqual(a.id, b.id, 'chaque réception crée sa propre ligne (id distinct)');
    assert.equal(a.contentHash, b.contentHash, 'empreinte identique (diagnostique)');
    assert.equal(hashContent(s.topic, s.payload), a.contentHash, 'sha256(topic‖payload)');
    const rows = inbox.pending(10);
    assert.equal(rows.length, 2, 'aucune réception supprimée par le hash');
    assert.deepEqual(inbox.countsByStatus(), { pending: 2 });
  } finally {
    inbox.close();
  }
});

test('transitions pending -> processing -> done', () => {
  const inbox = openInbox(':memory:');
  try {
    const { id } = inbox.append(sample());
    assert.equal(inbox.markProcessing(id), true, 'pending -> processing');
    assert.equal(inbox.markProcessing(id), false, 'pas de double transition processing');
    assert.deepEqual(inbox.countsByStatus(), { processing: 1 });
    assert.equal(inbox.markDone(id), true, 'processing -> done');
    assert.deepEqual(inbox.countsByStatus(), { done: 1 });
    assert.equal(inbox.pending().length, 0, 'done n\'est plus pending');
  } finally {
    inbox.close();
  }
});

test('transition processing -> pending (retry) : attempts, next_retry_at, last_error', () => {
  const inbox = openInbox(':memory:');
  try {
    const { id } = inbox.append(sample());
    inbox.markProcessing(id);
    const nextRetry = Date.now() + 30_000;
    assert.equal(inbox.retry(id, { error: new Error('Mongo down'), nextRetryAt: nextRetry }), true);
    const row = inbox.pending(10)[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1, 'attempts incrémenté');
    assert.equal(row.next_retry_at, nextRetry, 'prochain essai renseigné');
    assert.match(row.last_error, /Mongo down/);
    // second retry : attempts=2
    inbox.markProcessing(id);
    inbox.retry(id, { error: 'encore', nextRetryAt: nextRetry + 30_000 });
    assert.equal(inbox.pending(10)[0].attempts, 2);
  } finally {
    inbox.close();
  }
});

test('transition processing -> conflict (trace conservée)', () => {
  const inbox = openInbox(':memory:');
  try {
    const { id } = inbox.append(sample());
    inbox.markProcessing(id);
    assert.equal(inbox.markConflict(id, 'timestamp 12:05 déjà présent avec coordonnées différentes'), true);
    const counts = inbox.countsByStatus();
    assert.deepEqual(counts, { conflict: 1 });
    // un conflit n'est ni pending ni supprimé
    assert.equal(inbox.pending().length, 0);
  } finally {
    inbox.close();
  }
});

test('pending() retourne les entrées par ordre croissant de id', () => {
  const inbox = openInbox(':memory:');
  try {
    const ids = [inbox.append(sample()).id, inbox.append(sample()).id, inbox.append(sample()).id];
    inbox.markProcessing(ids[1]);
    inbox.markDone(ids[1]); // done -> plus pending
    const pending = inbox.pending(10);
    assert.deepEqual(pending.map((r) => r.id), [ids[0], ids[2]], 'ordre id croissant, done exclu');
  } finally {
    inbox.close();
  }
});

test('resetProcessing au démarrage : processing orphelin -> pending', () => {
  const inbox = openInbox(':memory:');
  try {
    const a = inbox.append(sample()).id;
    const b = inbox.append(sample()).id;
    inbox.markProcessing(a);
    inbox.markProcessing(b);
    assert.equal(inbox.resetProcessing(), 2, '2 entrées remises à pending');
    assert.deepEqual(inbox.countsByStatus(), { pending: 2 });
    assert.equal(inbox.pending().length, 2);
  } finally {
    inbox.close();
  }
});

test('fermeture + réouverture d\'une base fichier : données persistées, aucune suppression', (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, 'inbox.sqlite');
  let inbox = openInbox(file);
  const p = inbox.append(sample()).id;       // restera pending
  const c = inbox.append(sample()).id;       // passera en conflict
  inbox.markProcessing(c);
  inbox.markConflict(c, 'conflit métier');
  inbox.close();

  inbox = openInbox(file); // réouverture
  try {
    assert.equal(inbox.pragmas.journalMode, 'wal', 'WAL persistant après réouverture');
    const counts = inbox.countsByStatus();
    assert.deepEqual(counts, { pending: 1, conflict: 1 }, 'pending et conflict jamais supprimés, même après réouverture');
    const row = inbox.pending(10)[0];
    assert.equal(row.id, p);
    assert.equal(typeof row.payload, 'string');
    assert.equal(row.topic, 'transport/V1/position');
  } finally {
    inbox.close();
  }
});

test('erreur SQLite générique enveloppée en InboxError (violation de contrainte) + mapping des noms', () => {
  const inbox = openInbox(':memory:');
  try {
    assert.throws(
      () => inbox.append({ topic: null, payload: 'p' }),
      (err) => err instanceof InboxError && err.sqlCode.startsWith('SQLITE_CONSTRAINT'),
      'erreur SQLite enveloppée en InboxError avec sqlCode lisible'
    );
    // mapping des codes (constantes stables du protocole SQLite : primaire = errcode & 0xff)
    assert.equal(sqlErrorName(13), 'SQLITE_FULL');
    assert.equal(sqlErrorName(11), 'SQLITE_CORRUPT');
    assert.equal(sqlErrorName(19), 'SQLITE_CONSTRAINT');
    assert.equal(sqlErrorName(2067), 'SQLITE_CONSTRAINT_UNIQUE');
    assert.equal(sqlErrorName(1299), 'SQLITE_CONSTRAINT_NOTNULL');
    assert.equal(sqlErrorName(undefined), 'SQLITE_UNKNOWN');
    // l'inbox reste utilisable après l'erreur (ROLLBACK propre de la transaction)
    const { id } = inbox.append(sample());
    inbox.markProcessing(id);
    assert.equal(inbox.markDone(id), true, 'transaction annulée proprement, inbox encore utilisable');
  } finally {
    inbox.close();
  }
});

test('SQLITE_FULL réel (max_page_count=1 + gros payload) => InboxError degraded=true, aucune ligne, reprise après levée de la limite', (t) => {
  const dir = makeTempDir(t);
  const inbox = openInbox(path.join(dir, 'full.sqlite'));
  try {
    inbox.execRaw('PRAGMA max_page_count=1'); // simule un disque plein (limite de pages)
    assert.throws(
      () => inbox.append({ topic: 'transport/V1/position', payload: 'y'.repeat(20_000), vehicleId: 'V1' }),
      (err) =>
        err instanceof InboxError &&
        err.errcode === 13 &&
        err.sqlCode === 'SQLITE_FULL' &&
        err.degraded === true,
      'SQLITE_FULL => InboxError degraded=true (état dégradé explicite pour l\'appelant)'
    );
    assert.deepEqual(inbox.countsByStatus(), {}, 'aucune entrée créée : rien n\'est présenté comme durablement conservé');
    // reprise après "libération d'espace" (on lève la limite)
    inbox.execRaw('PRAGMA max_page_count=0');
    const { id } = inbox.append(sample());
    assert.equal(inbox.pending(10)[0].id, id, 'append réussi après levée de la limite');
  } finally {
    inbox.close();
  }
});

test('snapshotTo (VACUUM INTO) produit une copie cohérente et ouvrable', (t) => {
  const dir = makeTempDir(t);
  const inbox = openInbox(path.join(dir, 'inbox.sqlite'));
  try {
    inbox.append(sample());
    inbox.append(sample({ speed: 12 }));
    const snap = path.join(dir, 'snap.sqlite');
    inbox.snapshotTo(snap);
    const copy = openInbox(snap);
    try {
      assert.equal(copy.pending(10).length, 2, 'snapshot contient les 2 entrées pending');
      assert.deepEqual(copy.integrityCheck(), ['ok']);
    } finally {
      copy.close();
    }
  } finally {
    inbox.close();
  }
});

test('aucune suppression automatique : pending et conflict conservés après toutes les opérations', (t) => {
  const dir = makeTempDir(t);
  const inbox = openInbox(path.join(dir, 'inbox.sqlite'));
  try {
    const p1 = inbox.append(sample()).id;
    const p2 = inbox.append(sample()).id;
    const c1 = inbox.append(sample()).id;
    inbox.markProcessing(p2);
    inbox.retry(p2, { error: 'mongo down', nextRetryAt: Date.now() + 1000 });
    inbox.markProcessing(c1);
    inbox.markConflict(c1, 'conflit');
    // opérations diverses
    inbox.resetProcessing();
    inbox.pending(100);
    inbox.integrityCheck();
    const counts = inbox.countsByStatus();
    assert.equal(counts.pending, 2, 'p1 et p2 (retry) toujours là');
    assert.equal(counts.conflict, 1, 'conflit jamais supprimé');
    assert.equal(counts.done, undefined);
  } finally {
    inbox.close();
  }
});

test('append sur inbox fermée => InboxError ; close() idempotent', () => {
  const inbox = openInbox(':memory:');
  inbox.close();
  inbox.close(); // idempotent
  assert.throws(() => inbox.append(sample()), (err) => err instanceof InboxError && /fermée/.test(err.message));
  assert.throws(() => inbox.pending(), /fermée/);
});
