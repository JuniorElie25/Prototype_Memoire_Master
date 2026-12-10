import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.JWT_SECRET = 'test-secret-rate';

const { createRateLimiter } = await import('../utils/rate-limit.js');
const { signToken, ROLES } = await import('../auth/jwt.js');
const { setupSocket } = await import('../socket/events.js');
const { createApiRouter } = await import('../api/routes.js');
const express = (await import('express')).default;
const { io: ioc } = await import('socket.io-client');

test('limiteur : au-delà du seuil refusé, puis nouvelle fenêtre', () => {
  let t = 1_000;
  const rl = createRateLimiter({ windowMs: 1000, max: 2, now: () => t });
  assert.equal(rl.hit('a').allowed, true);
  assert.equal(rl.hit('a').allowed, true);
  const third = rl.hit('a');
  assert.equal(third.allowed, false);
  assert.ok(third.retryAfterMs > 0);
  assert.equal(rl.hit('b').allowed, true, 'clés indépendantes');
  t += 1001;
  assert.equal(rl.hit('a').allowed, true, 'nouvelle fenêtre');
});

test('limiteur : nettoyage des entrées expirées', () => {
  let t = 0;
  const rl = createRateLimiter({ windowMs: 100, max: 5, now: () => t });
  for (let i = 0; i < 50; i++) rl.hit(`k${i}`);
  assert.equal(rl.size, 50);
  t += 500;
  rl.hit('nouveau');
  assert.ok(rl.size <= 2, 'les clés expirées sont purgées');
});

const redisMock = { get: async () => null, set: async () => 'OK', del: async () => 1 };
const dbMock = { collection: () => ({}) };
const configMock = {
  vehicles: [{ id: 'V1', line: 'L1', label: 'Bus 1' }],
  lines: { L1: { name: 'Ligne 1', color: '#0b7a3b', waypoints: [] } },
};

async function start(limitsOverride) {
  const mk = (windowMs, max) => createRateLimiter({ windowMs, max });
  const limits = {
    api: mk(60_000, 1000),
    message: mk(60_000, 2),
    socketConnect: mk(60_000, 1000),
    socketPosition: mk(10_000, 3),
    ...limitsOverride,
  };
  const app = express();
  app.use(express.json());
  const server = http.createServer(app);
  const io = setupSocket(server, { log: () => {}, publish: async () => {}, redis: redisMock, limits });
  app.use(
    createApiRouter({
      db: dbMock, redis: redisMock, config: configMock,
      brokerState: { connected: true }, log: () => {}, io, publish: async () => {}, limits,
    })
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

const connect = (port, token) =>
  new Promise((resolve) => {
    const socket = ioc(`http://127.0.0.1:${port}`, { reconnection: false, timeout: 3000, auth: { token } });
    socket.on('connect', () => resolve({ socket, ok: true }));
    socket.on('connect_error', (err) => resolve({ socket, ok: false, error: err.message }));
  });

test('POST /message : 429 au-delà du seuil, même avec un jeton operator valide', async (t) => {
  const { server, port } = await start();
  t.after(() => server.close());
  const operator = signToken({ role: ROLES.OPERATOR });
  const post = () =>
    fetch(`http://127.0.0.1:${port}/api/vehicles/V1/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${operator}` },
      body: JSON.stringify({ text: 'test' }),
    });
  assert.equal((await post()).status, 201);
  assert.equal((await post()).status, 201);
  const r = await post();
  assert.equal(r.status, 429);
  assert.ok(r.headers.get('retry-after'));
});

test('POST /message : le seuil s\'applique aussi aux essais SANS jeton (borne le brute-force)', async (t) => {
  const { server, port } = await start();
  t.after(() => server.close());
  const post = () => fetch(`http://127.0.0.1:${port}/api/vehicles/V1/message`, { method: 'POST' });
  assert.equal((await post()).status, 401);
  assert.equal((await post()).status, 401);
  assert.equal((await post()).status, 429);
});

test('Socket.IO : handshakes limités par IP', async (t) => {
  const { server, port } = await start({ socketConnect: createRateLimiter({ windowMs: 60_000, max: 2 }) });
  t.after(() => server.close());
  const viewer = signToken({ role: ROLES.VIEWER });
  const a = await connect(port, viewer); assert.equal(a.ok, true); a.socket.disconnect();
  const b = await connect(port, viewer); assert.equal(b.ok, true); b.socket.disconnect();
  const c = await connect(port, viewer);
  assert.equal(c.ok, false);
  assert.match(c.error, /trop de connexions/);
});

test('Socket.IO : inondation de terminal:position bornée par connexion', async (t) => {
  const { server, port } = await start();
  t.after(() => server.close());
  const driver = signToken({ role: ROLES.DRIVER, vehicleId: 'V1' });
  const r = await connect(port, driver);
  assert.equal(r.ok, true);
  t.after(() => r.socket.disconnect());
  const acks = [];
  r.socket.on('terminal:ack', (a) => acks.push(a));
  for (let i = 0; i < 6; i++) {
    r.socket.emit('terminal:position', {
      vehicleId: 'V1', latitude: 5.33, longitude: -4.02,
      timestamp: new Date(Date.now() - 1000 - i).toISOString(), speed: 10,
    });
  }
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(acks.length, 6);
  assert.equal(acks.filter((a) => a.ok).length, 3);
  assert.equal(acks.filter((a) => !a.ok && /limite de débit/.test(a.errors[0])).length, 3);
});
