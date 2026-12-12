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
//
// Concurrence (audit 2026-12-12) : le traitement d'un même véhicule est
// sérialisé par une file de promesses (une par vehicleId). Sans cela, deux
// messages d'un même véhicule traités en parallèle (à cause des await : insert
// Mongo, lecture Redis) pouvaient tous deux lire le même lastTs et une position
// ancienne écrasait dans Redis une position plus récente. Les véhicules
// distincts ont des files séparées (traitement indépendant) et une file vide
// est supprimée de la Map (pas de fuite mémoire).
//
// Comptabilisation (audit 2026-12-12, intervention 2) : chaque message reçu
// aboutit à UNE SEULE catégorie terminale, déterminée une seule fois (variable
// `outcome`) et comptabilisée en un seul point. Invariant garanti (par session
// d'exécution, 5B) :
//   received = accepted + reordered + duplicates + rejected + errors + conflicts
// Signification des catégories :
//   - rejected   : invalide (JSON, schéma, topic, vehicleId) — rien d'écrit, pas d'entrée inbox ;
//   - duplicates : doublon STRICTEMENT identique (11000 + doc existant identique) — déjà persisté ;
//   - conflicts  : 11000 avec document existant DIFFÉRENT (conflit métier) — trace conservée
//                  dans l'inbox (état 'conflict'), PAS compté comme doublon (5C) ;
//   - errors     : échec de persistance (insert Mongo hors 11000), 11000 avec lecture du doc
//                  existant impossible, exception, amorçage impossible, ou append inbox
//                  échoué (ex. SQLITE_FULL : message NON conservé durablement) ;
//   - accepted   : persisté dans Mongo ET timestamp le plus récent (position courante) ;
//   - reordered  : persisté dans Mongo mais arrivé en retard (hors cache/diffusion).
// Hors invariant (diagnostics, un message peut en causer plusieurs) :
//   - seedErrors      : lecture Redis ou MongoDB échouée pendant l'amorçage de la
//                       référence chronologique (aucun repli silencieux sur une
//                       source potentiellement obsolète) ;
//   - diffusionErrors : écriture Redis ou émission Socket.IO échouée APRÈS la
//                       persistance Mongo. Le message reste accepted/reordered :
//                       un échec de cache/diffusion ne doit pas faire croire que
//                       la position n'a jamais été enregistrée ;
//   - inboxErrors    : toute erreur de l'inbox SQLite (append/mark*, SQLITE_FULL...).
//
// Inbox durable (intervention 6B, conception 5C) : chaque message VALIDE est
// d'abord appendé dans l'inbox SQLite (réception durable, id local), puis traité
// via la file du véhicule ; l'entrée passe processing → done (persisté Mongo, y
// compris reordered/duplicates-identique) ou conflict (11000 avec contenu
// différent) ; en cas d'échec Mongo elle reste pending avec attempts/next_retry_at
// (backoff plafonné 60 s) et sera rejouée (retryPending en session, rejoue au
// boot en 6C). Les rejeux ne réincrémentent ni received ni les compteurs
// terminaux (invariant par session).
export function createMessageHandler({
  positions,
  redis,
  io,
  stats,
  log = () => {},
  lastTsByVehicle,
  vehiclesById: vids = vehiclesById,
  inbox = null, // 6B : instance openInbox() ; null = comportement sans inbox (legacy)
}) {
  // Compteurs normalisés (tolérance si l'appelant ne fournit pas tout).
  for (const k of ['conflicts', 'inboxErrors', 'seedErrors', 'diffusionErrors']) {
    stats[k] ??= 0;
  }

  // vehicleId -> promesse de la dernière tâche en file pour ce véhicule.
  const queues = new Map();
  // inboxId -> nombre de tentatives (backoff plafonné à 60 s).
  const retryCount = new Map();

  // Comparaison « document existant strictement identique » (règle 5C §3) :
  // champs métier de models/position.js, HORS receivedAt (généré serveur).
  // sentAt n'est PAS supposé toujours fourni (?? null des deux côtés).
  function samePosition(doc, value) {
    const c = doc?.location?.coordinates;
    return (
      !!doc &&
      doc.vehicleId === value.vehicleId &&
      Array.isArray(c) &&
      c[0] === value.longitude &&
      c[1] === value.latitude &&
      (doc.speed ?? 0) === (value.speed ?? 0) &&
      (doc.synced ?? false) === (value.synced ?? false) &&
      (doc.sentAt ?? null) === (value.sentAt ?? null)
    );
  }

  // --- Helpers inbox (best-effort : une erreur inbox est diagnostiquée
  //     via inboxErrors mais n'empêche pas la classification du message) ---
  function inboxMarkProcessing(inboxId) {
    if (!inbox || inboxId == null) return;
    try {
      inbox.markProcessing(inboxId);
    } catch (err) {
      stats.inboxErrors++;
      log(`[mqtt] markProcessing échoué (id=${inboxId}) : ${err.message}`);
    }
  }
  function inboxRetry(inboxId, err) {
    if (!inbox || inboxId == null) return;
    try {
      const n = (retryCount.get(inboxId) ?? 0) + 1;
      retryCount.set(inboxId, n);
      const backoff = Math.min(1000 * 2 ** (n - 1), 60_000); // plafonné à 60 s
      inbox.retry(inboxId, { error: err, nextRetryAt: Date.now() + backoff });
    } catch (e) {
      stats.inboxErrors++;
      log(`[mqtt] retry inbox échoué (id=${inboxId}) : ${e.message}`);
    }
  }
  function inboxDone(inboxId) {
    if (!inbox || inboxId == null) return;
    try {
      inbox.markDone(inboxId);
      retryCount.delete(inboxId);
    } catch (err) {
      stats.inboxErrors++;
      log(`[mqtt] markDone échoué (id=${inboxId}) : ${err.message}`);
    }
  }
  function inboxConflict(inboxId, detail) {
    if (!inbox || inboxId == null) return;
    try {
      inbox.markConflict(inboxId, detail);
      retryCount.delete(inboxId);
    } catch (err) {
      stats.inboxErrors++;
      log(`[mqtt] markConflict échoué (id=${inboxId}) : ${err.message}`);
    }
  }

  // max(timestamp) d'un véhicule dans l'historique MongoDB (null si aucun doc,
  // ou si le timestamp est illisible). L'index unique { vehicleId, timestamp }
  // rend ce sort/limit efficace.
  async function findMaxTimestamp(vehicleId) {
    const docs = await positions
      .find({ vehicleId })
      .sort({ timestamp: -1 })
      .limit(1)
      .toArray();
    if (!docs.length) return null;
    const t = new Date(docs[0].timestamp).getTime();
    return Number.isNaN(t) ? null : t;
  }

  // Amorçage de la référence chronologique d'un véhicule (UNE FOIS par véhicule
  // et par processus). Référence = max(timestamp Redis, max(timestamp MongoDB)) :
  // les DEUX sources sont toujours consultées et comparées, car Redis (cache,
  // TTL 12 h, écrit uniquement sur les positions acceptées) peut contenir un
  // timestamp valide mais PLUS ANCIEN que l'historique Mongo (positions en retard
  // archivées dans Mongo sans toucher à Redis, écriture Redis en échec, etc.).
  //   - Redis illisible → incident tracé (seedErrors), on continue sur Mongo seul ;
  //   - Mongo illisible → on ne retient PAS Redis comme fiable (elle peut être
  //     obsolète sans qu'on puisse le savoir) : incident tracé (seedErrors) et
  //     amorçage considéré comme échoué (retour null, réessayé au prochain message,
  //     message courant classé 'errors') ;
  //   - les deux vides → 0 (aucun historique : la première position valide devient courante).
  async function seedLastTs(vehicleId) {
    let redisTs = null;
    try {
      const lastRaw = await redis.get(`vehicle:last:${vehicleId}`);
      if (lastRaw) {
        const parsed = new Date(JSON.parse(lastRaw).timestamp).getTime();
        if (!Number.isNaN(parsed)) redisTs = parsed;
      }
    } catch (err) {
      stats.seedErrors++;
      log(`[mqtt] lecture Redis échouée (${vehicleId}) : ${err.message}`);
    }
    let mongoTs;
    try {
      mongoTs = await findMaxTimestamp(vehicleId);
    } catch (err) {
      stats.seedErrors++;
      log(
        `[mqtt] lecture MongoDB échouée pour l'amorçage (${vehicleId}) : ${err.message} ` +
          '— Redis non retenu comme référence fiable'
      );
      return null;
    }
    if (redisTs === null && mongoTs === null) return 0; // aucune source remplie
    return Math.max(redisTs ?? Number.NEGATIVE_INFINITY, mongoTs ?? Number.NEGATIVE_INFINITY);
  }

  // Partie asynchrone du traitement. Appelée UNIQUEMENT via la file du
  // véhicule : jamais deux processPosition du même vehicleId en parallèle, ce
  // qui garantit que l'amorçage (lectures) et l'insertion (écriture) d'un même
  // véhicule ne s'entrelacent pas.
  //
  // ORDRE DES OPÉRATIONS (intervention 3) :
  //   1. amorçage de la référence chronologique = max(timestamp Redis, max(timestamp)
  //      MongoDB) — AVANT
  //      l'insertion du message courant, sinon celui-ci deviendrait son propre
  //      max(timestamp) dans Mongo et serait faussement classé reordered ;
  //   2. insertion systématique dans MongoDB (même si arrivé en retard) ;
  //   3. classification terminale (accepted si ts > référence, sinon reordered) ;
  //   4. mise à jour Redis + diffusion Socket.IO (best-effort) uniquement si le
  //      message est le plus récent — donc toujours APRÈS son archivage Mongo.
  // countStats=true pour une livraison MQTT (comptabilisée une fois) ;
  // false pour les rejeux internes (retryPending / boot 6C) : aucun double comptage.
  async function processPosition(value, topic, inboxId = null, countStats = true) {
    let outcome; // catégorie terminale — fixée UNE SEULE FOIS par message
    try {
      const { vehicleId } = value;
      const ts = value.timestamp.getTime();

      // 0) Inbox : l'entrée passe en processing.
      inboxMarkProcessing(inboxId);

      // 1) Amorçage (avant insertion). En cas d'échec, PAS de mise en cache :
      //    l'amorçage sera réessayé au prochain message du véhicule.
      let seedFailed = false;
      if (!lastTsByVehicle.has(vehicleId)) {
        const seeded = await seedLastTs(vehicleId);
        if (seeded === null) {
          seedFailed = true;
        } else {
          lastTsByVehicle.set(vehicleId, seeded);
        }
      }

      // 2) Écriture systématique dans l'historique (avant la décision finale).
      //    Dédoublonnage par l'index unique MongoDB : erreur 11000.
      let doc;
      try {
        doc = toGeoJson(value);
        await positions.insertOne(doc);
      } catch (err) {
        if (err?.code === 11000) {
          // Règle 5C §3 — trois branches, en lisant le document existant :
          let existing = null;
          let readErr = null;
          try {
            existing = await positions.findOne({ vehicleId, timestamp: value.timestamp });
          } catch (e) {
            readErr = e;
          }
          if (readErr || existing == null) {
            // lecture du doc existant impossible : on ne suppose rien,
            // l'entrée reste pending (retry), jamais abandonnée.
            outcome = 'errors';
            log(
              `[mqtt] 11000 mais document existant illisible (${topic}) : ` +
                (readErr ? readErr.message : 'introuvable')
            );
            inboxRetry(inboxId, readErr || new Error('document existant introuvable après 11000'));
          } else if (samePosition(existing, value)) {
            // doublon STRICTEMENT identique : déjà persisté
            outcome = 'duplicates';
            inboxDone(inboxId);
          } else {
            // conflit métier : même (vehicleId, timestamp), contenu différent.
            // Trace conservée (état conflict), PAS compté comme doublon.
            outcome = 'conflicts';
            log(
              `[mqtt] ALERTE conflit métier (${topic}) : timestamp ` +
                `${new Date(ts).toISOString()} déjà présent avec un contenu différent`
            );
            inboxConflict(
              inboxId,
              `conflit métier : timestamp ${new Date(ts).toISOString()} déjà présent avec contenu différent`
            );
          }
        } else {
          outcome = 'errors'; // insert impossible : message NON persisté pour l'instant
          log(`[mqtt] erreur MongoDB (${topic}) : ${err.message}`);
          inboxRetry(inboxId, err); // entrée conservée en pending, jamais abandonnée
        }
      }

      if (outcome === undefined) {
        // 3) Classification terminale.
        if (seedFailed) {
          // Amorçage impossible : le message est archivé (étape 2) mais, sans
          // référence fiable, il n'est PAS retenu comme position courante.
          // Incident signalé (seedErrors + log), compté 'errors' une seule fois.
          outcome = 'errors';
        } else {
          const lastTs = lastTsByVehicle.get(vehicleId);
          const isNewest = ts > lastTs;
          if (isNewest) {
            lastTsByVehicle.set(vehicleId, ts);
            outcome = 'accepted';
          } else {
            outcome = 'reordered';
            log(
              `[mqtt] message arrivé en retard mais enregistré (${vehicleId}) : ` +
                `${new Date(ts).toISOString()} <= ${new Date(lastTs).toISOString()}`
            );
          }

          // 4) Cache temps réel + diffusion, best-effort, uniquement si le plus
          //    récent. Un échec ici ne change PAS la catégorie du message (déjà
          //    persisté dans Mongo) : il est tracé dans diffusionErrors.
          if (isNewest) {
            try {
              await redis.set(
                `vehicle:last:${vehicleId}`,
                JSON.stringify(toApiPosition(doc)),
                'EX',
                43200
              );
            } catch (err) {
              stats.diffusionErrors++;
              log(`[mqtt] écriture Redis échouée (${topic}) : ${err.message}`);
            }
            try {
              const enriched = {
                ...toApiPosition(doc),
                line: vids[vehicleId]?.line || null,
                latencyMs: value.sentAt ? Date.now() - Number(value.sentAt) : null,
              };
              io.emit('position:update', enriched);
            } catch (err) {
              stats.diffusionErrors++;
              log(`[mqtt] émission Socket.IO échouée (${topic}) : ${err.message}`);
            }
          }
        }
      }
      // Persisté dans Mongo (accepted ou reordered) => entrée inbox done.
      // (Un échec Redis/Socket.IO après persistance ne change PAS done :
      //  il est tracé dans diffusionErrors.)
      inboxDone(inboxId);
    } catch (err) {
      // Filet de sécurité : si une exception inattendue survient avant la
      // classification, le message est compté 'errors' — et une seule fois.
      if (outcome === undefined) outcome = 'errors';
      log(`[mqtt] erreur de traitement (${topic}) : ${err.message}`);
      inboxRetry(inboxId, err);
    }

    // Point de comptabilisation UNIQUE par livraison MQTT. Les rejeux internes
    // (countStats=false) ne touchent ni received ni les catégories terminales :
    // invariant défini par session d'exécution (5B).
    if (countStats) {
      stats[outcome]++;
      if (outcome === 'accepted') stats.lastActivity = new Date();
    }
  }

  async function handleMessage(topic, payload, packet) {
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

    // 5) Inbox durable (6B) : append APRÈS validation complète, AVANT traitement.
    //    Chaque réception valide crée une ligne (jamais supprimée par le hash).
    let inboxId = null;
    if (inbox) {
      try {
        const res = inbox.append({
          topic,
          payload: payload.toString(),
          mqttMessageId: packet?.messageId ?? null, // diagnostique uniquement
          vehicleId: value.vehicleId,
        });
        inboxId = res.id;
      } catch (err) {
        // Append durable impossible (ex. SQLITE_FULL) : le message N'EST PAS
        // conservé durablement. Il n'est PAS traité comme conservé :
        // catégorie terminale 'errors' + diagnostic inboxErrors + alerte.
        stats.inboxErrors++;
        stats.errors++;
        log(
          `[mqtt] ALERTE append inbox échoué (${topic}) : ${err.message} ` +
            `[${err.sqlCode || 'SQLITE'}] — message NON conservé durablement`
        );
        return;
      }
    }

    // Sérialisation par véhicule : la tâche est chaînée à la précédente du
    // MÊME vehicleId (même si elle a échoué), jamais à celles des autres
    // véhicules, qui restent traités indépendamment.
    const { vehicleId } = value;
    const prev = queues.get(vehicleId) ?? Promise.resolve();
    const run = () => processPosition(value, topic, inboxId, true);
    const next = prev.then(run, run); // on enchaîne même si la précédente a rejeté
    queues.set(vehicleId, next);
    // File vide => entrée supprimée (évite la fuite mémoire). On ne supprime
    // que si cette promesse est toujours la tête de file.
    const cleanup = () => {
      if (queues.get(vehicleId) === next) queues.delete(vehicleId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  // 6C : anti-double-planification — ensemble des id inbox en cours de
  // planification/traitement. Une entrée ne peut être enfilée simultanément
  // ni par le rejeu initial (boot), ni par le timer de retry, ni par un
  // appel manuel de retryPending().
  const scheduled = new Set();
  let schedulingOpen = true;

  // Enfile une entrée inbox (rejeu) dans la file de SON véhicule, avec
  // countStats=false (aucun double comptage : l'invariant est par session).
  function enqueueEntry(row) {
    if (!schedulingOpen || scheduled.has(row.id)) return null; // déjà planifiée
    const vehicleId = row.vehicle_id || vehicleIdFromTopic(row.topic);
    if (!vehicleId) return null;
    let value;
    try {
      const parsed = validatePosition(JSON.parse(row.payload));
      if (!parsed.ok) return null; // append n'a lieu qu'après validation : ne devrait pas arriver
      value = parsed.value;
    } catch {
      return null;
    }
    scheduled.add(row.id);
    const prev = queues.get(vehicleId) ?? Promise.resolve();
    const run = () => processPosition(value, row.topic, row.id, false);
    const next = prev.then(run, run);
    queues.set(vehicleId, next);
    const cleanup = () => {
      if (queues.get(vehicleId) === next) queues.delete(vehicleId);
      scheduled.delete(row.id);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  // Réessaie les entrées inbox en attente dont next_retry_at est atteint
  // (en session). Renvoie le nombre d'entrées réenfilées (une seule fois chacune).
  async function retryPending({ force = false, now = Date.now(), limit = 1000 } = {}) {
    if (!inbox || !schedulingOpen) return 0;
    const rows = inbox.pending(limit);
    const tasks = [];
    for (const row of rows) {
      if (!force && row.next_retry_at != null && row.next_retry_at > now) continue;
      const t = enqueueEntry(row);
      if (t) tasks.push(t);
    }
    await Promise.all(tasks);
    return tasks.length;
  }

  // Rejeu initial au boot (6C) : remet 'processing' -> 'pending' (crash en
  // cours de traitement), puis enfile TOUTES les entrées pending par ordre de id.
  // Politique de démarrage documentée : on rejoue immédiatement même les
  // entrées dont next_retry_at est futur, car à ce stade AUCUN message MQTT
  // n'est encore accepté (le client MQTT démarre après) et le rejoue est
  // idempotent (index unique Mongo). next_retry_at ne gouverne que le timer
  // de retry en session.
  async function replayPending({ limit = 10000 } = {}) {
    if (!inbox || !schedulingOpen) return 0;
    inbox.resetProcessing();
    const rows = inbox.pending(limit);
    const tasks = [];
    for (const row of rows) {
      const t = enqueueEntry(row);
      if (t) tasks.push(t);
    }
    await Promise.all(tasks);
    return tasks.length;
  }

  // Laisse les traitements en cours terminer (utilisé à l'arrêt).
  const drainQueues = () => Promise.all([...queues.values()]);
  // Bloque toute nouvelle planification (arrêt).
  const stopScheduling = () => {
    schedulingOpen = false;
  };

  // Exposés pour les tests d'audit (fuite mémoire) et le rejeu (6C).
  handleMessage._queues = queues;
  handleMessage.retryPending = retryPending;
  handleMessage.replayPending = replayPending;
  handleMessage.drainQueues = drainQueues;
  handleMessage.stopScheduling = stopScheduling;
  return handleMessage;
}

export async function startMqttSubscriber({
  io,
  db,
  redis,
  brokerState,
  log,
  inbox = null,
  connectClient = mqtt.connect, // injectable pour les tests (pas de broker réel)
}) {
  // Port 1883 désactivé côté broker : TLS obligatoire (8883) en production.
  const url = process.env.MQTT_URL || 'mqtts://localhost:8883';

  const positions = db.collection('positions');
  const stats = {
    received: 0,
    accepted: 0,
    rejected: 0,
    duplicates: 0,
    reordered: 0,
    errors: 0,
    conflicts: 0, // 5C : 11000 avec document existant différent (trace, pas un doublon)
    // Diagnostics HORS invariant (received = accepted + reordered + duplicates
    // + rejected + errors + conflicts) : incidents de cache/diffusion/inbox.
    seedErrors: 0,
    diffusionErrors: 0,
    inboxErrors: 0,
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
    inbox,
  });

  // 6C : rejeu initial AVANT de créer/connecter le client MQTT — le subscriber
  // n'accepte aucun nouveau message avant que les entrées pending soient
  // planifiées dans les files par véhicule (voir politique dans replayPending).
  if (inbox) {
    const reset = inbox.resetProcessing();
    const replayed = await handleMessage.replayPending();
    log(
      `[mqtt] rejeu initial planifié AVANT connexion MQTT : ${reset} entrées processing ` +
        `remises à pending, ${replayed} entrées enfilées par véhicule`
    );
  }

  const client = connectClient(url, {
    clientId: 'prototype-backend-sub',
    clean: false,
    ...mqttClientOptions(),
  });
  log(`[mqtt] client MQTT créé (${url}) — rejeu initial déjà planifié`);

  // Rejeu périodique (en session) des entrées inbox en attente dont le
  // next_retry_at est atteint. Anti-double-planification : set `scheduled`.
  let retryTimer = null;
  if (inbox) {
    retryTimer = setInterval(() => {
      Promise.resolve(handleMessage.retryPending()).catch((err) =>
        log(`[mqtt] retryPending : ${err.message}`)
      );
    }, 30_000);
    retryTimer.unref?.(); // ne bloque pas l'arrêt du processus
  }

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

  client.on('message', (topic, payload, packet) => {
    handleMessage(topic, payload, packet).catch((err) => {
      // Filet anti-crash UNIQUEMENT : processPosition classe déjà toute erreur
      // dans `errors` (comptabilisation unique en fin de traitement). On ne
      // re-incrémente PAS stats.errors ici pour préserver l'invariant
      // received = accepted + reordered + duplicates + rejected + errors + conflicts.
      log(`[mqtt] erreur inattendue (${topic}) : ${err.message}`);
    });
  });

  return {
    client,
    stats,
    emitStatus,
    retryPending: handleMessage.retryPending,
    replayPending: handleMessage.replayPending,
    drainQueues: handleMessage.drainQueues,
    stopScheduling: handleMessage.stopScheduling,
    retryTimer,
  };
}
