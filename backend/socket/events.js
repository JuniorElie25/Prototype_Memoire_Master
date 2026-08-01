import { Server } from 'socket.io';
import { validatePosition } from '../utils/validate.js';
import { vehicleConfig, vehiclesById } from '../config/index.js';

export function setupSocket(httpServer, { log, publish, redis } = {}) {
  const io = new Server(httpServer, {
    cors: { origin: (process.env.SOCKET_CORS_ORIGIN || 'true').split(',') },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  io.on('connection', (socket) => {
    log?.(`[socket] client connecté : ${socket.id}`);

    // Le terminal chauffeur s'identifie et rejoint la salle de son véhicule.
    socket.on('terminal:register', async (payload) => {
      const vehicleId = payload?.vehicleId;
      const vehicle = vehiclesById[vehicleId];
      if (!vehicle) {
        socket.emit('terminal:error', {
          message: `véhicule inconnu : ${vehicleId}`,
        });
        return;
      }
      socket.join(`vehicle:${vehicleId}`);
      log?.(`[socket] terminal ${vehicleId} enregistré (${socket.id})`);

      socket.emit('terminal:config', {
        vehicleId,
        vehicle: {
          id: vehicle.id,
          line: vehicle.line,
          label: vehicle.label,
        },
        lines: vehicleConfig.lines,
      });

      // Message opérateur en attente pendant la déconnexion (store-and-forward).
      try {
        const raw = await redis?.get(`vehicle:message:${vehicleId}`);
        if (raw) {
          socket.emit('driver:message', JSON.parse(raw));
          await redis?.del(`vehicle:message:${vehicleId}`);
        }
      } catch (err) {
        log?.(`[socket] lecture message en attente : ${err.message}`);
      }
    });

    // Position émise par le terminal : validée puis relayée sur MQTT pour
    // rejoindre le pipeline standard (dédoublonnage, Mongo, Redis, position:update).
    socket.on('terminal:position', (payload) => {
      const vehicleId = payload?.vehicleId;
      if (!vehiclesById[vehicleId]) {
        socket.emit('terminal:ack', {
          ok: false,
          errors: [`véhicule inconnu : ${vehicleId}`],
        });
        return;
      }
      const { ok, errors, value } = validatePosition(payload);
      if (!ok) {
        socket.emit('terminal:ack', { ok: false, errors });
        return;
      }
      publish(`transport/${vehicleId}/position`, JSON.stringify(value), { qos: 1 })
        .then(() => socket.emit('terminal:ack', { ok: true }))
        .catch((err) => {
          log?.(`[socket] relais MQTT (${vehicleId}) : ${err.message}`);
          socket.emit('terminal:ack', { ok: false, errors: [err.message] });
        });
    });

    socket.on('disconnect', (reason) =>
      log?.(`[socket] client déconnecté : ${socket.id} (${reason})`)
    );
  });

  return io;
}
