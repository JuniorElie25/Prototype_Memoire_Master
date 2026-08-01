import { Router } from 'express';
import { toApiPosition } from '../models/position.js';
import { vehiclesById } from '../config/index.js';
import { statusOf } from '../utils/status.js';

export function createApiRouter({ db, redis, config, brokerState, log }) {
  const router = Router();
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

  return router;
}
