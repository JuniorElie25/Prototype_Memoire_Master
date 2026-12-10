import { io } from 'socket.io-client';
import { SERVER, OPERATOR_TOKEN } from '../config.js';

export const socket = io(SERVER, {
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionDelayMax: 10000,
  auth: { token: OPERATOR_TOKEN }, // middleware JWT côté serveur
});

export function onPosition(cb) {
  socket.on('position:update', cb);
}

export function onStatus(cb) {
  socket.on('system:status', cb);
}
