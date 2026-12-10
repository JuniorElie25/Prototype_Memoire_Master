import { Router } from 'express';
import { toApiPosition } from '../models/position.js';
import { vehiclesById } from '../config/index.js';
import { statusOf } from '../utils/status.js';
import { requireAuth, requireRole } from './middleware/auth.js';
import { ROLES } from '../auth/jwt.js';
import { expressRateLimit, rateLimitsFromEnv } from '../utils/rate-limit.js';

export function createApiRouter({
  db,
  redis,
  config,
  brokerState,
  log,
  io,
  publish,
  limits = rateLimitsFromEnv(),
}) {
  const router = Router();
  // Limitation de débit globale de l'API, par IP.
  router.use('/api', expressRateLimit(limits.api));
  const positions = db.collection('positions');

  const getLast = async (vehicleId) => {
    const raw = await redis.get(`vehicle:last:${vehicleId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  router.get('/api/health', (_req, res) => {
    res.json({ ok: true, ts: new Date().toISOString() });
  });

  router.get('/api/system/status', async (_req, res) => {
    const vehicles = [];
    for (const v of config.vehicles) {
      const last = await getLast(v.id);
      vehicles.push({
        id: v.id,
        line: v.line,
        label: v.label,
        last,
        status: last ? statusOf(last.receivedAt) : 'jamais',
      });
    }
    const counts = vehicles.reduce(
      (acc, v) => {
        acc[v.status] = (acc[v.status] || 0) + 1;
        return acc;
      },
      {}
    );
    res.json({
      broker: brokerState.connected,
      ts: new Date().toISOString(),
      counts,
      vehicles,
    });
  });

  router.get('/api/vehicles', (_req, res) => {
    res.json({
      lines: config.lines,
      vehicles: config.vehicles.map((v) => ({
        id: v.id,
        line: v.line,
        label: v.label,
      })),
    });
  });

  router.get('/api/vehicles/positions', async (_req, res) => {
    const out = [];
    for (const v of config.vehicles) {
      const last = await getLast(v.id);
      if (last) out.push({ ...last, line: v.line });
    }
    res.json(out);
  });

  router.get('/api/vehicles/:id/position', async (req, res) => {
    const last = await getLast(req.params.id);
    if (!last) {
      return res.status(404).json({ error: 'position inconnue' });
    }
    res.json({ ...last, line: vehiclesById[req.params.id]?.line || null });
  });

  router.get('/api/vehicles/:id/history', async (req, res) => {
    const limit = Math.max(
      1,
      Math.min(parseInt(req.query.limit, 10) || 50, 500)
    );
    const docs = await positions
      .find({ vehicleId: req.params.id })
      .sort({ timestamp: -1 })
      .limit(limit)
      .toArray();
    res.json(docs.map(toApiPosition));
  });

  // Message opérateur → chauffeur. Route d'écriture protégée : jeton JWT
  // avec le rôle `operator` exigé (les routes de lecture restent publiques
  // pour la PWA usager). Stocké dans Redis (TTL 1 h) pour être délivré à la
  // reconnexion du terminal, relayé en Socket.IO sur la salle du véhicule et
  // publié sur MQTT command/{vehicleId}/announcement (futur app Android).
  router.post(
    '/api/vehicles/:id/message',
    expressRateLimit(limits.message), // avant l'authentification (borne aussi les essais de jetons)
    requireAuth,
    requireRole(ROLES.OPERATOR),
    async (req, res) => {
      const vehicleId = req.params.id;
      if (!vehiclesById[vehicleId]) {
        return res.status(404).json({ error: 'véhicule inconnu' });
      }
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text || text.length > 200) {
        return res
          .status(400)
          .json({ error: 'message invalide (1 à 200 caractères)' });
      }
      const msg = {
        vehicleId,
        text,
        operator:
          typeof req.body?.operator === 'string' && req.body.operator.trim()
            ? req.body.operator.trim()
            : 'Opérateur',
        ts: new Date().toISOString(),
      };
      try {
        await redis.set(`vehicle:message:${vehicleId}`, JSON.stringify(msg), 'EX', 3600);
        io.to(`vehicle:${vehicleId}`).emit('driver:message', msg);
        try {
          await publish(`command/${vehicleId}/announcement`, JSON.stringify(msg), {
            qos: 1,
          });
        } catch (err) {
          log?.(`[message] MQTT (${vehicleId}) : ${err.message}`);
        }
        res.status(201).json(msg);
      } catch (err) {
        log?.(`[message] erreur (${vehicleId}) : ${err.message}`);
        res.status(500).json({ error: 'stockage du message impossible' });
      }
    }
  );

  return router;
}
