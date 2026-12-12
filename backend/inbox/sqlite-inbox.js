// =============================================================================
// Inbox durable locale (SQLite) — intervention 6A, conception validée en 5C.
//
// Objectif : conserver chaque message MQTT reçu JUSQU'À sa persistance
// confirmée dans MongoDB, pour combler la fenêtre de perte identifiée à
// l'audit 4 (mqtt.js 5.15.2 en MQTT 3.1.1 envoie le PUBACK avant la fin du
// traitement applicatif : un échec d'insert Mongo = perte définitive).
//
// Principes (conception 5C) :
//   - chaque RÉCEPTION crée une ligne (id AUTOINCREMENT) : le hash du contenu
//     n'est JAMAIS unique et ne supprime JAMAIS une réception ;
//   - AUCUNE suppression automatique des entrées `pending` ou `conflict` ;
//   - SQLITE_FULL (13) => erreur explicite avec degraded=true (état dégradé
//     géré par l'appelant ; un tampon mémoire n'est JAMAIS une garantie durable) ;
//   - SQLITE_CORRUPT (11) et autres erreurs enveloppées en InboxError avec errcode.
//
// Module isolé : ne touche ni au subscriber MQTT, ni au serveur, ni à Mongo.
// Utilise UNIQUEMENT le module natif node:sqlite de Node 24 (aucun package).
// =============================================================================

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// Codes résultat SQLite (constantes stables du protocole ; node:sqlite 24.14.1
// expose err.errcode — code étendu — mais pas ces constantes dans `constants`).
// Le code primaire = errcode & 0xff ; les codes étendus précisent la contrainte.
const SQLITE_CORRUPT = 11;
const SQLITE_FULL = 13;
const SQLITE_CONSTRAINT = 19;
const PRIMARY_NAMES = {
  [SQLITE_CORRUPT]: 'SQLITE_CORRUPT',
  [SQLITE_FULL]: 'SQLITE_FULL',
  [SQLITE_CONSTRAINT]: 'SQLITE_CONSTRAINT',
};
const EXTENDED_NAMES = {
  2067: 'UNIQUE', // SQLITE_CONSTRAINT_UNIQUE (observé empiriquement)
  1299: 'NOTNULL', // SQLITE_CONSTRAINT_NOTNULL
  1555: 'PRIMARYKEY',
  787: 'FOREIGNKEY',
};

export function sqlErrorName(errcode) {
  if (typeof errcode !== 'number') return 'SQLITE_UNKNOWN';
  const primary = errcode & 0xff;
  const base = PRIMARY_NAMES[primary];
  if (!base) return `SQLITE_${errcode}`;
  if (errcode === primary) return base;
  const ext = EXTENDED_NAMES[errcode];
  return ext ? `${base}_${ext}` : `${base}_${errcode}`;
}

// Erreur métier de l'inbox : conserve le code brut SQLite (errcode) et un nom
// lisible (sqlCode). degraded=true signale SQLITE_FULL (disque plein).
export class InboxError extends Error {
  constructor(message, { errcode, sqlCode, degraded = false } = {}) {
    super(message);
    this.name = 'InboxError';
    this.errcode = errcode;
    this.sqlCode = sqlCode ?? sqlErrorName(errcode);
    this.degraded = degraded;
  }
}

function wrapSqliteError(err) {
  if (err instanceof InboxError) return err;
  const errcode = typeof err?.errcode === 'number' ? err.errcode : undefined;
  return new InboxError(err?.message || String(err), {
    errcode,
    sqlCode: sqlErrorName(errcode),
    degraded: errcode === SQLITE_FULL,
  });
}

// Empreinte diagnostique NON unique : sha256(topic ‖ payload).
export function hashContent(topic, payload) {
  return createHash('sha256').update(`${topic}\n${payload}`).digest('hex');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox(
  id INTEGER PRIMARY KEY AUTOINCREMENT,   -- identité de réception locale
  topic TEXT NOT NULL,
  payload TEXT NOT NULL,                   -- brut, pour rejeu fidèle
  content_hash TEXT NOT NULL,              -- empreinte diagnostique, NON unique
  mqtt_message_id INTEGER,                   -- diagnostique uniquement
  vehicle_id TEXT,                          -- extrait après validation (rejeu par véhicule)
  received_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','processing','done','conflict')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_inbox_status  ON inbox(status, id);
CREATE INDEX IF NOT EXISTS idx_inbox_vehicle ON inbox(vehicle_id, id);
CREATE INDEX IF NOT EXISTS idx_inbox_hash    ON inbox(content_hash);
`;

// Transaction explicite : BEGIN IMMEDIATE / COMMIT, ROLLBACK en cas d'erreur.
function withTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* base fermée/corrompue : on propage l'erreur d'origine */ }
    throw err;
  }
}

// =============================================================================
// openInbox(dbPath) — dbPath = chemin fichier ('data/inbox.sqlite') ou ':memory:'
// =============================================================================
export function openInbox(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    throw wrapSqliteError(err); // ex. SQLITE_CORRUPT à l'ouverture
  }

  // PRAGMA : activation puis VÉRIFICATION par lecture.
  const pragmas = {};
  try {
    pragmas.journalMode = db.prepare('PRAGMA journal_mode=WAL').get().journal_mode;
    db.exec('PRAGMA synchronous=FULL');
    pragmas.synchronous = db.prepare('PRAGMA synchronous').get().synchronous; // 2 = FULL
    db.exec('PRAGMA busy_timeout=5000');
    // NB : la colonne retournée par PRAGMA busy_timeout s'appelle "timeout"
    pragmas.busyTimeout = Object.values(db.prepare('PRAGMA busy_timeout').get())[0];
    withTx(db, () => db.exec(SCHEMA));
  } catch (err) {
    try { db.close(); } catch { /* déjà fermée */ }
    throw wrapSqliteError(err);
  }

  const stmts = {
    append: db.prepare(
      `INSERT INTO inbox(topic, payload, content_hash, mqtt_message_id, vehicle_id, received_at)
       VALUES(?, ?, ?, ?, ?, ?)`
    ),
    pending: db.prepare(
      `SELECT * FROM inbox WHERE status='pending' ORDER BY id ASC LIMIT ?`
    ),
    markProcessing: db.prepare(
      `UPDATE inbox SET status='processing' WHERE id=? AND status='pending'`
    ),
    retry: db.prepare(
      `UPDATE inbox SET status='pending', attempts=attempts+1, next_retry_at=?, last_error=?
       WHERE id=? AND status='processing'`
    ),
    done: db.prepare(
      `UPDATE inbox SET status='done', last_error=NULL WHERE id=? AND status='processing'`
    ),
    conflict: db.prepare(
      `UPDATE inbox SET status='conflict', last_error=? WHERE id=? AND status='processing'`
    ),
    resetProcessing: db.prepare(
      `UPDATE inbox SET status='pending' WHERE status='processing'`
    ),
    counts: db.prepare(
      `SELECT status, COUNT(*) AS n FROM inbox GROUP BY status`
    ),
    integrity: db.prepare('PRAGMA integrity_check'),
  };

  let closed = false;

  return {
    path: dbPath,
    pragmas, // relus après activation : { journalMode, synchronous, busyTimeout }

    // Empreinte diagnostique (non unique) d'un contenu.
    hashContent,

    // Ajoute UNE réception (toujours une nouvelle ligne, même contenu identique).
    // Retourne { id, contentHash }. Lève InboxError (degraded=true si SQLITE_FULL).
    append({ topic, payload, mqttMessageId = null, vehicleId = null }) {
      if (closed) throw new InboxError('inbox fermée');
      const payloadStr = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
      const contentHash = hashContent(topic, payloadStr);
      try {
        const row = withTx(db, () =>
          stmts.append.run(topic, payloadStr, contentHash, mqttMessageId, vehicleId, Date.now())
        );
        return { id: Number(row.lastInsertRowid), contentHash };
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // Entrées en attente, ordre croissant des id (ordre de réception).
    pending(limit = 1000) {
      if (closed) throw new InboxError('inbox fermée');
      try {
        return stmts.pending.all(limit);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // pending -> processing. Retourne true si la transition a eu lieu.
    markProcessing(id) {
      if (closed) throw new InboxError('inbox fermée');
      try {
        return withTx(db, () => stmts.markProcessing.run(id).changes === 1);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // processing -> pending avec compteur de tentatives (erreur temporaire).
    retry(id, { error, nextRetryAt }) {
      if (closed) throw new InboxError('inbox fermée');
      const msg = error instanceof Error ? error.message : String(error);
      try {
        return withTx(db, () =>
          stmts.retry.run(nextRetryAt ?? null, msg, id).changes === 1
        );
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // processing -> done (persisté dans Mongo, y compris doublon 11000 identique).
    markDone(id) {
      if (closed) throw new InboxError('inbox fermée');
      try {
        return withTx(db, () => stmts.done.run(id).changes === 1);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // processing -> conflict (11000 avec document existant DIFFÉRENT : trace conservée).
    markConflict(id, detail) {
      if (closed) throw new InboxError('inbox fermée');
      const msg = detail instanceof Error ? detail.message : String(detail);
      try {
        return withTx(db, () => stmts.conflict.run(msg, id).changes === 1);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // Au démarrage : remet les entrées 'processing' (crash en cours de traitement) à 'pending'.
    // Retourne le nombre d'entrées réinitialisées.
    resetProcessing() {
      if (closed) throw new InboxError('inbox fermée');
      try {
        return withTx(db, () => Number(stmts.resetProcessing.run().changes));
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // Compteurs par état (diagnostic / tests). AUCUNE suppression ici.
    countsByStatus() {
      if (closed) throw new InboxError('inbox fermée');
      const out = {};
      for (const row of stmts.counts.all()) out[row.status] = row.n;
      return out;
    },

    integrityCheck() {
      if (closed) throw new InboxError('inbox fermée');
      try {
        return stmts.integrity.all().map((r) => Object.values(r)[0]);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // SQL brut (PRAGMA, maintenance, tests) — erreurs enveloppées en InboxError.
    execRaw(sql) {
      if (closed) throw new InboxError('inbox fermée');
      try {
        return db.exec(sql);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // Requête en lecture seule (diagnostics/tests) : retourne les lignes.
    queryRaw(sql, ...params) {
      if (closed) throw new InboxError('inbox fermée');
      try {
        return db.prepare(sql).all(...params);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // Snapshot cohérent d'une base OUVERTE (sauvegarde à chaud, voir 5C §6).
    snapshotTo(destPath) {
      if (closed) throw new InboxError('inbox fermée');
      try {
        db.exec(`VACUUM INTO '${String(destPath).replace(/'/g, "''")}'`);
      } catch (err) {
        throw wrapSqliteError(err);
      }
    },

    // Fermeture propre : checkpoint WAL (TRUNCATE) puis close. Jamais de suppression de données.
    close() {
      if (closed) return;
      closed = true;
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* best-effort */ }
      db.close();
    },
  };
}
