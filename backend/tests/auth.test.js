import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// Secret de test défini AVANT les imports dynamiques du module jwt.
process.env.JWT_SECRET = 'test-secret-auth';

const { signToken, ROLES } = await import('../auth/jwt.js');
const { setupSocket } = await import('../socket/events.js');
const { createApiRouter } = await import('../api/routes.js');
const express = (await import('express')).default;
const { io: ioc } = await import('socket.io-client');

const redisMock = {
  get: async () => null,
  set: async () => 'OK',
  del: async () => 1,
};
const dbMock = {
  collection: () => ({
    find: () => ({
      sort: () => ({ limit: () => ({ toArray: async () => [] }) }),
    }),
  }),
};
const configMock = {
  vehicles: [{ id: 'V1', line: 'L1', label: 'Bus 1' }],
  lines: { L1: { name: 'Ligne 1', color: '#0b7a3b', waypoints: [] } },
};

async function startTestServer() {
  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  const io = setupSocket(server, {
    log: () => {},
    publish: async () => {},
    redis: redisMock,
  });
  app.use(
    createApiRouter({
      db: dbMock,
      redis: redisMock,
      config: configMock,
      brokerState: { connected: true, connectedAt: new Date() },
      log: () => {},
      io,
      publish: async () => {},
    })
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function connectSocket(port, token) {
  return new Promise((resolve) => {
    const socket = ioc(`http://127.0.0.1:${port}`, {
      reconnection: false,
      timeout: 3000,
      auth: token ? { token } : {},
    });
    socket.on('connect', () => resolve({ socket, ok: true }));
    socket.on('connect_error', (err) => resolve({ socket, ok: false, error: err.message }));
  });
}

test('auth Socket.IO + REST (serveur réel, mocks)', async (t) => {
  const { server, port } = await startTestServer();
  t.after(() => server.close());

  const viewerToken = signToken({ role: ROLES.VIEWER });
  const driverV1 = signToken({ role: ROLES.DRIVER, vehicleId: 'V1' });
  const driverV2 = signToken({ role: ROLES.DRIVER, vehicleId: 'V2' });
  const operator = signToken({ role: ROLES.OPERATOR });

  await t.test('connexion Socket.IO sans jeton -> refusée (connect_error)', async () => {
    const r = await connectSocket(port, null);
    assert.equal(r.ok, false);
    assert.match(r.error, /jeton/i);
    r.socket.disconnect();
  });

  await t.test('connexion avec jeton invalide -> refusée', async () => {
    const r = await connectSocket(port, 'jetonbidon');
    assert.equal(r.ok, false);
    r.socket.disconnect();
  });

  await t.test('connexion viewer valide -> acceptée', async () => {
    const r = await connectSocket(port, viewerToken);
    assert.equal(r.ok, true);
    r.socket.disconnect();
  });

  await t.test('terminal driver V2 ne peut pas s\'enregistrer pour V1 (anti-usurpation)', async () => {
    const r = await connectSocket(port, driverV2);
    assert.equal(r.ok, true);
    const errP = new Promise((res) => r.socket.on('terminal:error', res));
    r.socket.emit('terminal:register', { vehicleId: 'V1' });
    const err = await errP;
    assert.match(err.message, /jeton driver requis/);
    r.socket.disconnect();
  });

  await t.test('terminal driver V1 s\'enregistre pour V1 -> terminal:config reçu', async () => {
    const r = await connectSocket(port, driverV1);
    assert.equal(r.ok, true);
    const cfgP = new Promise((res) => r.socket.on('terminal:config', res));
    r.socket.emit('terminal:register', { vehicleId: 'V1' });
    const cfg = await cfgP;
    assert.equal(cfg.vehicleId, 'V1');
    r.socket.disconnect();
  });

  await t.test('terminal driver V2 ne peut pas publier de position pour V1', async () => {
    const r = await connectSocket(port, driverV2);
    const ackP = new Promise((res) => r.socket.on('terminal:ack', res));
    r.socket.emit('terminal:position', {
      vehicleId: 'V1',
      latitude: 5.33,
      longitude: -4.02,
      timestamp: new Date().toISOString(),
    });
    const ack = await ackP;
    assert.equal(ack.ok, false);
    r.socket.disconnect();
  });

  await t.test('POST message sans jeton -> 401', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/vehicles/V1/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(res.status, 401);
  });

  await t.test('POST message avec jeton driver -> 403 (rôle operator requis)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/vehicles/V1/message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driverV1}`,
      },
      body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(res.status, 403);
  });

  await t.test('POST message avec jeton operator -> 201', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/vehicles/V1/message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operator}`,
      },
      body: JSON.stringify({ text: 'pause à l\'arrêt', operator: 'Centre' }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.vehicleId, 'V1');
  });

  await t.test('GET /api/vehicles reste publique (PWA usager)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/vehicles`);
    assert.equal(res.status, 200);
  });
});
