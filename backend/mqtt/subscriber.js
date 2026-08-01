import mqtt from 'mqtt';
import { validatePosition } from '../utils/validate.js';
import { toGeoJson, toApiPosition } from '../models/position.js';
import { vehiclesById } from '../config/index.js';

export function startMqttSubscriber({ io, db, redis, brokerState, log }) {
  const url = process.env.MQTT_URL || 'mqtt://localhost:1883';

  const client = mqtt.connect(url, {
    clientId: 'prototype-backend-sub',
    clean: false,
    keepalive: 60,
    reconnectPeriod: 10000,
    protocolVersion: 4,
  });

  const positions = db.collection('positions');
  const stats = {
    received: 0,
    accepted: 0,
    rejected: 0,
    duplicates: 0,
    reordered: 0,
    errors: 0,
    lastActivity: null,
  };

  const emitStatus = () => {
    io.emit('system:status', {
      ts: new Date().toISOString(),
      broker: brokerState.connected,
      brokerConnectedAt: brokerState.connectedAt || null,
      stats,
    });
  };

  client.on('connect', async () => {
    log(`[mqtt] connecté à ${url}`);
    brokerState.connected = true;
    brokerState.connectedAt = new Date();
    try {
      await client.subscribe('transport/+/position', { qos: 1 });
      log('[mqtt] abonné à transport/+/position (QoS 1)');
    } catch (err) {
      log(`[mqtt] erreur abonnement : ${err.message}`);
    }
    emitStatus();
  });

  client.on('reconnect', () => log('[mqtt] reconnexion en cours...'));
  client.on('close', () => {
    brokerState.connected = false;
    log('[mqtt] déconnecté');
    emitStatus();
  });
  client.on('error', (err) => {
    brokerState.connected = false;
    log(`[mqtt] erreur : ${err.message}`);
    emitStatus();
  });

  client.on('message', async (topic, payload) => {
    stats.received++;

    let raw;
    try {
      raw = JSON.parse(payload.toString());
    } catch {
      stats.rejected++;
      return;
    }

    const { ok, errors, value } = validatePosition(raw);
    if (!ok) {
      stats.rejected++;
      log(`[mqtt] message rejeté (${topic}) : ${errors.join(', ')}`);
      return;
    }

    try {
      const { vehicleId } = value;

      const lastRaw = await redis.get(`vehicle:last:${vehicleId}`);
      let lastTs = 0;
      if (lastRaw) {
        try {
          lastTs = new Date(JSON.parse(lastRaw).timestamp).getTime();
        } catch {
          lastTs = 0;
        }
      }

      const ts = value.timestamp.getTime();

      // Dédoublonnage strict (retransmission QoS 1)
      if (lastTs && lastTs === ts) {
        stats.duplicates++;
        return;
      }

      // Continuité des horodatages : un message antérieur à la dernière
      // position connue est hors ordre (rejeu non chronologique) → rejet.
      // Le flush store-and-forward reste chronologique (monotone), il n'est
      // donc pas affecté par ce contrôle.
      if (lastTs && ts < lastTs) {
        stats.reordered++;
        log(
          `[mqtt] message hors ordre rejeté (${vehicleId}) : ` +
            `${new Date(ts).toISOString()} < ${new Date(lastTs).toISOString()}`
        );
        return;
      }

      stats.accepted++;
      stats.lastActivity = new Date();

      const doc = toGeoJson(value);
      try {
        await positions.insertOne(doc);
      } catch (err) {
        // Index unique {vehicleId, timestamp} : rediffusion QoS1 idempotente.
        if (err?.code === 11000) {
          stats.duplicates++;
          return;
        }
        throw err;
      }

      // Toute position acceptée est plus récente que la dernière connue :
      // mise à jour du cache temps réel Redis + diffusion Socket.IO.
      await redis.set(
        `vehicle:last:${vehicleId}`,
        JSON.stringify(toApiPosition(doc)),
        'EX',
        43200
      );

      const enriched = {
        ...toApiPosition(doc),
        line: vehiclesById[vehicleId]?.line || null,
        latencyMs: value.sentAt ? Date.now() - Number(value.sentAt) : null,
      };
      io.emit('position:update', enriched);
    } catch (err) {
      // Frontière d'erreur : une panne transitoire Redis/Mongo ne doit pas
      // faire planter le processus (rejets non gérés = crash en Node ≥15).
      stats.errors++;
      log(`[mqtt] erreur de traitement (${topic}) : ${err.message}`);
    }
  });

  return { client, stats, emitStatus };
}
