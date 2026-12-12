import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import cors from 'cors';
import { connectMongo, getClient } from './db/mongo.js';
import { createRedis } from './db/redis.js';
import { setupSocket } from './socket/events.js';
import { createApiRouter } from './api/routes.js';
import { startMqttSubscriber } from './mqtt/subscriber.js';
import { createPublisher } from './mqtt/publisher.js';
import { openInbox } from './inbox/sqlite-inbox.js';
import { vehicleConfig } from './config/index.js';
import { statusOf } from './utils/status.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const log = (msg) => console.log(new Date().toISOString(), msg);

// Symétrique avec Redis (ioredis retente) : une panne Mongo au démarrage
// (maintenance, redémarrage) ne bloque pas le boot, elle retente en boucle.
async function connectMongoWithRetry() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await connectMongo();
    } catch (err) {
      if (err.fatal) {
        log(`[mongo] ERREUR FATALE, arrêt du serveur : ${err.message}`);
        process.exit(1);
      }
      log(`[mongo] connexion refusée (essai ${attempt}) : ${err.message}`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

// =============================================================================
// boot() — séquence de démarrage (intervention 6C). Ordre imposé :
//   1. connexion MongoDB (retry en boucle en production) ;
//   2. ouverture de l'inbox SQLite (INBOX_PATH, défaut backend/data/inbox.sqlite)
//      + VÉRIFICATION des PRAGMA — toute erreur est FATALE et explicite :
//      jamais de bascule silencieuse en mode legacy sans inbox ;
//   3. subscriber MQTT : le rejeu initial des entrées pending est planifié
//      AVANT la création/connexion du client MQTT (dans startMqttSubscriber),
//      donc aucun nouveau message n'est accepté avant le rejeu ;
//   4. HTTP écoute (indépendant de l'inbox) ;
//   5. Redis reste en arrière-plan : c'est un cache (lectures avec repli,
//      ioredis retente) — ni HTTP ni le subscriber n'en dépendent au démarrage.
// Le dossier backend/data/ n'est PAS servi par Express (seules les routes /api
// le sont ; la PWA est servie séparément) et est exclu de Git (.gitignore).
// =============================================================================
export async function boot({
  env = process.env,
  connectMongoFn = connectMongoWithRetry,
  openInboxFn = openInbox,
  createRedisFn = createRedis,
  createPublisherFn = createPublisher,
  connectClient, // injecté dans startMqttSubscriber (tests : pas de broker réel)
  registerSignals = true,
  exitFn = process.exit,
  logFn = log,
} = {}) {
  const L = logFn;

  const app = express();
  app.use(cors({ origin: (env.SOCKET_CORS_ORIGIN || 'true').split(',') }));
  app.use(express.json());

  const server = http.createServer(app);
  const redis = createRedisFn();
  const publisher = createPublisherFn({ log: L });
  const io = setupSocket(server, { log: L, publish: publisher.publish, redis });

  // 1) MongoDB d'abord : le rejeu et les routes en dépendent.
  const db = await connectMongoFn();
  L('[mongo] connecté');

  // 2) Inbox SQLite : ouverture + vérification des PRAGMA (erreur = fatal).
  const inboxPath = env.INBOX_PATH || path.join(__dirname, 'data', 'inbox.sqlite');
  // Dossier de données : créé avec des permissions restrictives (0750), non servi par Express.
  fs.mkdirSync(path.dirname(inboxPath), { recursive: true, mode: 0o750 });
  let inbox;
  try {
    inbox = openInboxFn(inboxPath);
    const p = inbox.pragmas; // relus après activation
    if (p.journalMode !== 'wal' || p.synchronous !== 2 || p.busyTimeout !== 5000) {
      throw new Error(`PRAGMA inattendus après ouverture : ${JSON.stringify(p)}`);
    }
    L(
      `[inbox] ouverte : ${inboxPath} (journal_mode=${p.journalMode}, ` +
        `synchronous=${p.synchronous}, busy_timeout=${p.busyTimeout})`
    );
  } catch (err) {
    // Arrêt explicite — PAS de mode legacy silencieux sans inbox durable.
    const fatal = new Error(
      `ERREUR FATALE ouverture inbox (${inboxPath}) : ${err.message} — arrêt du serveur, pas de mode legacy`
    );
    fatal.fatal = true;
    throw fatal;
  }

  const brokerState = { connected: false, connectedAt: null };

  app.use(
    createApiRouter({
      db,
      redis,
      config: vehicleConfig,
      brokerState,
      log: L,
      io,
      publish: publisher.publish,
    })
  );

  // 3) Subscriber MQTT — rejoue les entrées pending AVANT de connecter le client MQTT.
  const subscriber = await startMqttSubscriber({
    io,
    db,
    redis,
    brokerState,
    log: L,
    inbox,
    ...(connectClient ? { connectClient } : {}),
  });

  // 4) HTTP écoute (ne dépend pas de l'inbox).
  const PORT = env.PORT || 3001;
  server.listen(PORT, () => L(`[http] API + Socket.IO sur :${PORT}`));

  const statusTimer = setInterval(async () => {
    try {
      const vehicles = [];
      for (const v of vehicleConfig.vehicles) {
        const raw = await redis.get(`vehicle:last:${v.id}`);
        if (!raw) {
          vehicles.push({ id: v.id, line: v.line, last: null, status: 'jamais' });
          continue;
        }
        const last = JSON.parse(raw);
        vehicles.push({
          id: v.id,
          line: v.line,
          last,
          status: statusOf(last.receivedAt),
        });
      }
      const counts = vehicles.reduce(
        (acc, v) => {
          if (v.status === 'normal') acc.online++;
          else if (v.status === 'retard') acc.delayed++;
          else if (v.status === 'coupure') acc.cut++;
          return acc;
        },
        { total: vehicles.length, online: 0, delayed: 0, cut: 0 }
      );
      io.emit('system:status', {
        ts: new Date().toISOString(),
        broker: brokerState.connected,
        counts,
        vehicles,
        stats: subscriber.stats,
      });
    } catch (err) {
      L(`[status] erreur : ${err.message}`);
    }
  }, 30_000);
  statusTimer.unref?.();

  // 5) Fermeture propre (SIGINT/SIGTERM) : stoppe les réceptions MQTT et les
  //    nouvelles planifications, laisse les traitements en cours finir (borné),
  //    conserve les entrées non terminées dans SQLite (jamais supprimées),
  //    checkpoint WAL + fermeture propre de l'inbox. En cas de terminaison
  //    forcée (SIGKILL), RIEN n'est perdu : les entrées restent pending et
  //    seront rejouées au prochain boot — on ne prétend pas terminer les
  //    traitements en cas de kill forcé.
  const shutdown = async () => {
    L('[serveur] arrêt en cours...');
    try {
      subscriber.stopScheduling?.(); // bloque les nouvelles planifications
    } catch {}
    try {
      subscriber.client.end(true); // stoppe les nouvelles réceptions MQTT
    } catch {}
    try {
      await Promise.race([
        subscriber.drainQueues?.() ?? Promise.resolve(),
        new Promise((r) => setTimeout(r, 5000)), // borné : on ne bloque pas l'arrêt
      ]);
    } catch {}
    try {
      inbox.close(); // checkpoint WAL (TRUNCATE) + close ; AUCUNE suppression de données
    } catch {}
    try {
      getClient()?.close();
    } catch {}
    server.close(() => exitFn(0));
    setTimeout(() => exitFn(0), 3000).unref();
  };

  if (registerSignals) {
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  return {
    app,
    server,
    io,
    redis,
    publisher,
    db,
    inbox,
    inboxPath,
    subscriber,
    statusTimer,
    shutdown,
  };
}

// Exécution uniquement si lancé directement (node server.js) — permet d'importer
// boot() dans les tests sans effet de bord.
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  boot().catch((err) => {
    console.error(new Date().toISOString(), err.fatal ? 'FATAL' : 'ERREUR', err.message);
    process.exit(1);
  });
}
