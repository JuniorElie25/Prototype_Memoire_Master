import { io } from 'socket.io-client';
import { SERVER } from '../config.js';

export const socket = io(SERVER, {
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionDelayMax: 10000,
});

export function onPosition(cb) {
  socket.on('position:update', cb);
}

export function onStatus(cb) {
  socket.on('system:status', cb);
}
