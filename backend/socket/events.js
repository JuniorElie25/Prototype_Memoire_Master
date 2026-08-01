import { Server } from 'socket.io';

export function setupSocket(httpServer, { log } = {}) {
  const io = new Server(httpServer, {
    cors: { origin: (process.env.SOCKET_CORS_ORIGIN || 'true').split(',') },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  io.on('connection', (socket) => {
    log?.(`[socket] client connecté : ${socket.id}`);
    socket.on('disconnect', (reason) =>
      log?.(`[socket] client déconnecté : ${socket.id} (${reason})`)
    );
  });

  return io;
}
