import { Server } from 'socket.io';
import { validatePosition } from '../utils/validate.js';
import { vehicleConfig, vehiclesById } from '../config/index.js';
import { verifyToken, ROLES } from '../auth/jwt.js';
import { rateLimitsFromEnv } from '../utils/rate-limit.js';

export function setupSocket(
  httpServer,
  { log, publish, redis, limits = rateLimitsFromEnv() } = {}
) {
  const io = new Server(httpServer, {
    cors: { origin: (process.env.SOCKET_CORS_ORIGIN || 'true').split(',') },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  // Authentification par jeton JWT à la connexion : le client fournit
  // `auth: { token }` dans le handshake. Sans jeton valide, la connexion
  // est refusée (anti-usurpation).
  io.use((socket, next) => {
    // Limitation de débit des handshakes, par IP (avant toute vérification de
    // jeton : borne aussi les essais de jetons).
    const rl = limits.socketConnect.hit(socket.handshake.address || 'inconnu');
    if (!rl.allowed) {
      return next(new Error('trop de connexions, réessayer plus tard'));
    }
    const token = socket.handshake.auth?.token;
    if (!token) {
      return next(new Error('jeton manquant (auth.token)'));
    }
    const { ok, payload, error } = verifyToken(token);
    if (!ok) {
      return next(new Error(`jeton invalide : ${error}`));
    }
    socket.auth = payload;
    next();
  });

  // Un terminal chauffeur ne peut agir que pour le véhicule de son jeton.
  const canDrive = (socket, vehicleId) =>
    socket.auth?.role === ROLES.DRIVER && socket.auth.vehicleId === vehicleId;

  io.on('connection', (socket) => {
    log?.(`[socket] client connecté : ${socket.id} (rôle ${socket.auth?.role})`);

    // Le terminal chauffeur s'identifie et rejoint la salle de son véhicule.
    socket.on('terminal:register', async (payload) => {
      const vehicleId = payload?.vehicleId;
      if (!canDrive(socket, vehicleId)) {
        socket.emit('terminal:error', {
          message: `jeton driver requis pour le véhicule : ${vehicleId}`,
        });
        return;
      }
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
      // Limitation de débit par connexion (nominal : 1 position / 30 s).
      if (!limits.socketPosition.hit(socket.id).allowed) {
        socket.emit('terminal:ack', {
          ok: false,
          errors: ['limite de débit dépassée (trop de positions)'],
        });
        return;
      }
      const vehicleId = payload?.vehicleId;
      if (!canDrive(socket, vehicleId)) {
        socket.emit('terminal:ack', {
          ok: false,
          errors: [`jeton driver requis pour le véhicule : ${vehicleId}`],
        });
        return;
      }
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

    socket.on('disconnect', (reason) => {
      limits.socketPosition.forget(socket.id);
      log?.(`[socket] client déconnecté : ${socket.id} (${reason})`);
    });
  });

  return io;
}
