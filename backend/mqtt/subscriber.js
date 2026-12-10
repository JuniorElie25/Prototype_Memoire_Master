import mqtt from 'mqtt';
import { validatePosition } from '../utils/validate.js';
import { toGeoJson, toApiPosition } from '../models/position.js';
import { vehiclesById } from '../config/index.js';
import { mqttClientOptions } from './client-options.js';

// Extrait le vehicleId d'un topic strictement de la forme
// transport/<vehicleId>/position. Retourne null si le topic est mal formé
// (nombre de segments différent de 3, préfixe/suffixe inattendu, segment vide).
export function vehicleIdFromTopic(topic) {
  if (typeof topic !== 'string') return null;
  const parts = topic.split('/');
  if (parts.length !== 3) return null;
  const [prefix, id, suffix] = parts;
  if (prefix !== 'transport' || suffix !== 'position' || !id) return null;
  return id;
}

// Handler de message extrait pour être testable unitairement (sans broker).
//
// Flux (correction S3 — plus de perte au rejeu store-and-forward) :
//   réception → validation → ÉCRITURE MongoDB systématique (même si l'horodatage
//   est ancien) → dédoublonnage par l'index unique { vehicleId, timestamp }
//   (erreur 11000) → Redis + Socket.IO UNIQUEMENT si timestamp > dernière position
//   connue ; sinon stats.reordered++ mais le message est quand même enregistré.
export function createMessageHandler({
  positions,
  redis,
  io,
  stats,
  log = () => {},
  lastTsByVehicle,
  vehiclesById: vids = vehiclesById,
}) {
  return async function handleMessage(topic, payload) {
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

    // Anti-usurpation par le contenu : l'ACL du broker borne le TOPIC sur lequel
    // un véhicule peut publier, pas le contenu du message. Le vehicleId du
    // message doit donc être celui du topic, sinon un véhicule authentifié
    // pourrait enregistrer des positions au nom d'un autre.
    const topicVehicleId = vehicleIdFromTopic(topic);
    if (topicVehicleId === null) {
      stats.rejected++;
      log(`[mqtt] topic mal formé, message rejeté (${topic})`);
      return;
    }
    if (value.vehicleId !== topicVehicleId) {
      stats.rejected++;
      log(
        `[mqtt] vehicleId du message (${value.vehicleId}) différent de celui du topic ` +
          `(${topicVehicleId}) : message rejeté (${topic})`
      );
      return;
    }

    const { vehicleId } = value;
    const ts = value.timestamp.getTime();

    // Écriture systématique dans l'historique. Le dédoublonnage (retransmission
    // QoS 1, rejeu) repose sur l'index unique MongoDB : erreur 11000 = doublon.
    let doc;
    try {
      doc = toGeoJson(value);
      await positions.insertOne(doc);
    } catch (err) {
      if (err?.code === 11000) {
        stats.duplicates++;
        return;
      }
      stats.errors++;
      log(`[mqtt] erreur MongoDB (${topic}) : ${err.message}`);
      return;
    }

    // Dernière position connue : cache en mémoire (persiste au-delà du TTL
    // Redis), amorcé depuis Redis au premier message du véhicule.
    let lastTs = lastTsByVehicle.get(vehicleId);
    if (lastTs === undefined) {
      lastTs = 0;
      try {
        const lastRaw = await redis.get(`vehicle:last:${vehicleId}`);
        if (lastRaw) {
          const parsed = new Date(JSON.parse(lastRaw).timestamp).getTime();
          if (!Number.isNaN(parsed)) lastTs = parsed;
        }
      } catch {
        lastTs = 0;
      }
      lastTsByVehicle.set(vehicleId, lastTs);
    }

    try {
      if (ts > lastTs) {
        lastTsByVehicle.set(vehicleId, ts);
        stats.accepted++;
        stats.lastActivity = new Date();

        // Cache temps réel + diffusion : uniquement la position la plus récente.
        await redis.set(
          `vehicle:last:${vehicleId}`,
          JSON.stringify(toApiPosition(doc)),
          'EX',
          43200
        );

        const enriched = {
          ...toApiPosition(doc),
          line: vids[vehicleId]?.line || null,
          latencyMs: value.sentAt ? Date.now() - Number(value.sentAt) : null,
        };
        io.emit('position:update', enriched);
      } else {
        // Arrivé en retard (rejeu) : déjà écrit dans MongoDB ci-dessus, mais on
        // ne met à jour ni le cache temps réel ni la diffusion.
        stats.reordered++;
        log(
          `[mqtt] message arrivé en retard mais enregistré (${vehicleId}) : ` +
            `${new Date(ts).toISOString()} <= ${new Date(lastTs).toISOString()}`
        );
      }
    } catch (err) {
      // Frontière d'erreur : une panne transitoire Redis ne doit pas faire
      // planter le processus (rejets non gérés = crash en Node ≥15).
      stats.errors++;
      log(`[mqtt] erreur de traitement (${topic}) : ${err.message}`);
    }
  };
}

export function startMqttSubscriber({ io, db, redis, brokerState, log }) {
  // Port 1883 désactivé côté broker : TLS obligatoire (8883) en production.
  const url = process.env.MQTT_URL || 'mqtts://localhost:8883';

  const client = mqtt.connect(url, {
    clientId: 'prototype-backend-sub',
    clean: false,
    ...mqttClientOptions(),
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
  const lastTsByVehicle = new Map();

  const handleMessage = createMessageHandler({
    positions,
    redis,
    io,
    stats,
    log,
    lastTsByVehicle,
  });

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

  client.on('message', (topic, payload) => {
    handleMessage(topic, payload).catch((err) => {
      stats.errors++;
      log(`[mqtt] erreur de traitement (${topic}) : ${err.message}`);
    });
  });

  return { client, stats, emitStatus };
}
