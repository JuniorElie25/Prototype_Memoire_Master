import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { connectMongo, getClient } from './db/mongo.js';
import { createRedis } from './db/redis.js';
import { setupSocket } from './socket/events.js';
import { createApiRouter } from './api/routes.js';
import { startMqttSubscriber } from './mqtt/subscriber.js';
import { createPublisher } from './mqtt/publisher.js';
import { vehicleConfig } from './config/index.js';
import { statusOf } from './utils/status.js';

const log = (msg) => console.log(new Date().toISOString(), msg);

const app = express();
app.use(cors({ origin: (process.env.SOCKET_CORS_ORIGIN || 'true').split(',') }));
app.use(express.json());

const server = http.createServer(app);
const redis = createRedis();
const publisher = createPublisher({ log });
const io = setupSocket(server, { log, publish: publisher.publish, redis });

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

const db = await connectMongoWithRetry();
log('[mongo] connecté');

const brokerState = { connected: false, connectedAt: null };

app.use(
  createApiRouter({
    db,
    redis,
    config: vehicleConfig,
    brokerState,
    log,
    io,
    publish: publisher.publish,
  })
);

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => log(`[http] API + Socket.IO sur :${PORT}`));

const subscriber = startMqttSubscriber({ io, db, redis, brokerState, log });

setInterval(async () => {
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
    log(`[status] erreur : ${err.message}`);
  }
}, 30_000);

const shutdown = () => {
  log('[serveur] arrêt en cours...');
  try {
    subscriber.client.end(true);
  } catch {}
  try {
    getClient()?.close();
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
