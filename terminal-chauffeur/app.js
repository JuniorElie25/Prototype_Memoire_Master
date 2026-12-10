'use strict';

// Terminal embarqué chauffeur : affichage (carte, arrêts, messages opérateur)
// + émetteur GPS (simulé ou réel) avec buffer store-and-forward local.
// Les positions sont envoyées au backend (Socket.IO), qui les relaie sur MQTT
// transport/{vehicleId}/position : elles traversent ainsi le pipeline standard.

const HOST = location.hostname || 'localhost';
const SAME_ORIGIN = location.protocol === 'https:' || location.port === '3001';
const SERVER = SAME_ORIGIN ? location.origin : `http://${HOST}:3001`;

const BUFFER_KEY = 'terminal-chauffeur:pending';
const TOKEN_KEY = 'terminal-chauffeur:token';
const BUFFER_MAX = 1000;
const CUTOFF_MS = 6 * 3600 * 1000; // purge des positions de plus de 6 h

const $ = (id) => document.getElementById(id);

const els = {
  connDot: $('conn-dot'),
  connText: $('conn-text'),
  vehicleTitle: $('vehicle-title'),
  lineName: $('line-name'),
  lineBadge: $('line-badge'),
  banner: $('banner'),
  bannerText: $('banner-text'),
  bannerMeta: $('banner-meta'),
  bannerClose: $('banner-close'),
  nextStop: $('next-stop'),
  nextDetail: $('next-detail'),
  speed: $('speed'),
  lastEmit: $('last-emit'),
  buffer: $('buffer'),
  mode: $('mode'),
  selVehicle: $('sel-vehicle'),
  selInterval: $('sel-interval'),
  selMode: $('sel-mode'),
  selBoot: $('sel-boot'),
  selToken: $('sel-token'),
  btnBoot: $('btn-boot'),
  btnCut: $('btn-cut'),
  overlay: $('overlay'),
};

const state = {
  vehicleId: null,
  token: localStorage.getItem(TOKEN_KEY) || '', // jeton JWT driver (auth Socket.IO)
  line: null, // { id, name, color, waypoints }
  waypoints: [],
  socket: null,
  map: null,
  vehicleMarker: null,
  linePolyline: null,
  stopMarkers: [],
  nextStopIndex: 0,
  sim: { target: 0, dir: 1 },
  intervalMs: 30000,
  mode: 'sim', // 'sim' | 'gps'
  gpsPos: null,
  cut: false,
  timer: null,
  pending: [], // buffer store-and-forward (positions non émises)
  lastLat: null,
  lastLng: null,
  lastSpeed: 0,
  lastEmitAt: null,
};

function setConnection(online, text) {
  els.connDot.className = 'dot ' + (online ? 'online' : 'offline');
  els.connText.textContent = text;
}

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLng = ((b[1] - a[1]) * Math.PI) / 180;
  const la1 = (a[0] * Math.PI) / 180;
  const la2 = (b[0] * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function loadBuffer() {
  try {
    const raw = localStorage.getItem(BUFFER_KEY);
    state.pending = raw ? JSON.parse(raw) : [];
  } catch {
    state.pending = [];
  }
}

function saveBuffer() {
  try {
    localStorage.setItem(BUFFER_KEY, JSON.stringify(state.pending));
  } catch {
    /* stockage indisponible : buffer en mémoire seulement */
  }
}

function pruneBuffer() {
  const cutoff = Date.now() - CUTOFF_MS;
  const before = state.pending.length;
  state.pending = state.pending.filter((p) => {
    return new Date(p.timestamp).getTime() > cutoff;
  });
  if (state.pending.length !== before) saveBuffer();
}

function renderBuffer() {
  els.buffer.textContent = state.pending.length;
}

function renderInfo() {
  els.speed.textContent = state.lastSpeed.toFixed(1);
  els.mode.textContent = state.mode === 'sim' ? 'simulé' : 'GPS réel';
  els.lastEmit.textContent = state.lastEmitAt
    ? new Date(state.lastEmitAt).toLocaleTimeString('fr-FR')
    : '—';
  renderBuffer();
  if (state.waypoints.length) {
    const next = state.waypoints[state.nextStopIndex];
    if (next) {
      els.nextStop.textContent = `Arrêt ${state.nextStopIndex + 1} / ${state.waypoints.length}`;
      const d = state.lastLat != null ? haversineKm([state.lastLat, state.lastLng], next) : null;
      const eta =
        d != null && state.lastSpeed > 2
          ? `dans ${Math.round((d / state.lastSpeed) * 60)} min`
          : '—';
      els.nextDetail.textContent =
        d != null ? `à ${(d * 1000).toFixed(0)} m — ${eta}` : `[${next[0].toFixed(4)}, ${next[1].toFixed(4)}]`;
    }
  }
}

function simPosition() {
  const wp = state.waypoints;
  if (!wp.length) return null;
  if (wp.length < 2) {
    return { lat: wp[0][0], lng: wp[0][1], speed: 18 };
  }
  const s = state.sim;
  const a = wp[s.target];
  const b = wp[s.target + s.dir] ?? wp[s.target];
  const step = 0.03 + Math.random() * 0.04;
  const lat = a[0] + (b[0] - a[0]) * step;
  const lng = a[1] + (b[1] - a[1]) * step;
  if (haversineKm([lat, lng], b) < 0.02) {
    s.target += s.dir;
    if (s.target >= wp.length - 1) s.dir = -1;
    if (s.target <= 0) s.dir = 1;
  }
  return {
    lat: lat + (Math.random() - 0.5) * 0.0004,
    lng: lng + (Math.random() - 0.5) * 0.0004,
    speed: 18 + Math.random() * 25,
  };
}

function nextStopFor(lat, lng) {
  if (!state.waypoints.length) return;
  const idx = state.mode === 'sim' ? state.sim.target + state.sim.dir : null;
  let next;
  if (idx !== null && idx >= 0 && idx < state.waypoints.length) {
    next = idx;
  } else {
    let best = 0;
    let bestD = Infinity;
    state.waypoints.forEach((wp, i) => {
      const d = haversineKm([lat, lng], wp);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    next = Math.min(best + 1, state.waypoints.length - 1);
  }
  state.nextStopIndex = next;
}

function buildPayload(lat, lng, speed) {
  return {
    vehicleId: state.vehicleId,
    latitude: lat,
    longitude: lng,
    timestamp: new Date().toISOString(),
    speed: Math.round(speed * 10) / 10,
    heading: Math.random() * 360,
    accuracy: 5 + Math.random() * 15,
    batteryLevel: navigator.getBattery
      ? Math.round(50 + Math.random() * 50)
      : null,
    networkType: navigator.connection?.effectiveType || 'wifi',
    sentAt: Date.now(),
  };
}

function emitOrBuffer(payload) {
  if (state.socket?.connected && !state.cut) {
    state.socket.emit('terminal:position', payload);
    state.lastEmitAt = Date.now();
  } else {
    state.pending.push(payload);
    if (state.pending.length > BUFFER_MAX) state.pending.shift();
    saveBuffer();
  }
  state.lastLat = payload.latitude;
  state.lastLng = payload.longitude;
  state.lastSpeed = payload.speed;
}

function flushBuffer() {
  if (!state.socket?.connected || state.cut) return;
  let sent = 0;
  while (state.pending.length && state.socket.connected && !state.cut) {
    const payload = state.pending.shift();
    state.socket.emit('terminal:position', payload);
    state.lastEmitAt = Date.now();
    sent++;
  }
  if (sent) {
    saveBuffer();
    renderBuffer();
  }
}

function tick() {
  let pos = state.mode === 'sim' ? simPosition() : state.gpsPos || simPosition();
  if (!pos) return;
  nextStopFor(pos.lat, pos.lng);
  emitOrBuffer(buildPayload(pos.lat, pos.lng, pos.speed));
  updateMap(pos.lat, pos.lng);
  renderInfo();
}

function startEmitter() {
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(tick, state.intervalMs);
}

// ---------- Carte ----------
function initMap() {
  if (state.map) return;
  state.map = L.map('map').setView([5.3364, -4.0266], 13);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(state.map);
}

function drawLine() {
  if (!state.line || !state.waypoints.length) return;
  if (state.linePolyline) state.linePolyline.remove();
  state.stopMarkers.forEach((m) => m.remove());
  state.stopMarkers = [];

  state.linePolyline = L.polyline(state.waypoints, {
    color: state.line.color,
    weight: 4,
    opacity: 0.8,
  }).addTo(state.map);

  state.waypoints.forEach((wp, i) => {
    state.stopMarkers.push(
      L.marker(wp, {
        icon: L.divIcon({
          className: '',
          html: `<div class="stop-marker" data-i="${i}"></div>`,
          iconSize: [12, 12],
          iconAnchor: [6, 6],
        }),
      }).addTo(state.map)
    );
  });

  state.map.fitBounds(L.latLngBounds(state.waypoints), { padding: [40, 40] });
}

function updateMap(lat, lng) {
  if (!state.map) return;
  if (!state.vehicleMarker) {
    const icon = L.divIcon({
      className: 'vehicle-marker',
      html: `<div class="dot" style="background:${state.line?.color || '#00a693'}"></div><div class="label">${state.vehicleId}</div>`,
      iconSize: [44, 32],
      iconAnchor: [22, 16],
      popupAnchor: [0, -16],
    });
    state.vehicleMarker = L.marker([lat, lng], { icon }).addTo(state.map);
  } else {
    state.vehicleMarker.setLatLng([lat, lng]);
  }
  highlightNextStop();
}

function highlightNextStop() {
  state.stopMarkers.forEach((m, i) => {
    const dot = m.getElement();
    if (dot) {
      dot.style.borderColor = i === state.nextStopIndex ? '#fff' : 'var(--accent-ink)';
      dot.style.width = i === state.nextStopIndex ? '16px' : '12px';
      dot.style.height = i === state.nextStopIndex ? '16px' : '12px';
      dot.style.marginLeft = i === state.nextStopIndex ? '-2px' : '0';
      dot.style.marginTop = i === state.nextStopIndex ? '-2px' : '0';
    }
  });
}

// ---------- Socket.IO ----------
function connect() {
  state.socket = io(SERVER, {
    reconnection: true,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 10000,
    auth: { token: state.token }, // middleware JWT côté serveur
  });

  state.socket.on('connect', () => {
    setConnection(true, 'Serveur connecté');
    state.socket.emit('terminal:register', { vehicleId: state.vehicleId });
    flushBuffer();
  });

  state.socket.on('connect_error', (err) => {
    // Jeton manquant/invalide : le serveur refuse la connexion (401 JWT).
    setConnection(false, `Connexion refusée : ${err.message}`);
  });

  state.socket.on('disconnect', () => {
    setConnection(false, 'Déconnecté — buffer actif');
  });

  state.socket.on('terminal:config', (cfg) => {
    const line = cfg.lines[cfg.vehicle.line];
    if (!line) return;
    state.line = { id: cfg.vehicle.line, name: line.name, color: line.color, waypoints: line.waypoints };
    state.waypoints = line.waypoints || [];
    els.vehicleTitle.textContent = `${cfg.vehicle.label || cfg.vehicleId} — ${cfg.vehicleId}`;
    els.lineName.textContent = line.name;
    els.lineBadge.style.background = line.color;
    els.lineBadge.textContent = cfg.vehicle.line;
    drawLine();
    renderInfo();
  });

  state.socket.on('terminal:ack', (ack) => {
    if (!ack?.ok) {
      console.warn('Position rejetée :', ack?.errors);
    }
  });

  state.socket.on('terminal:error', (err) => {
    // Ex. : jeton driver d'un autre véhicule (anti-usurpation côté serveur)
    setConnection(false, `Terminal : ${err.message}`);
  });

  state.socket.on('driver:message', (msg) => showBanner(msg));
}

function showBanner(msg) {
  els.bannerText.textContent = msg.text;
  els.bannerMeta.textContent = `${msg.operator} · ${new Date(msg.ts).toLocaleTimeString('fr-FR')}`;
  els.banner.classList.remove('hidden');
}

// ---------- GPS réel ----------
function startGps() {
  if (!('geolocation' in navigator)) {
    els.mode.textContent = 'indisponible';
    state.mode = 'sim';
    return;
  }
  navigator.geolocation.watchPosition(
    (pos) => {
      state.gpsPos = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        speed: pos.coords.speed != null && pos.coords.speed >= 0
          ? (pos.coords.speed * 3.6)
          : state.lastSpeed || 0,
      };
    },
    () => {
      state.mode = 'sim';
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
  );
}

// ---------- Chargement / sélection véhicule ----------
async function fetchConfig() {
  const res = await fetch(`${SERVER}/api/vehicles`);
  return res.json();
}

async function loadInitialPosition() {
  try {
    const res = await fetch(`${SERVER}/api/vehicles/${state.vehicleId}/position`);
    if (!res.ok) return;
    const p = await res.json();
    state.lastLat = p.latitude;
    state.lastLng = p.longitude;
    state.lastSpeed = p.speed ?? 0;
    state.map?.setView([p.latitude, p.longitude], 15);
    updateMap(p.latitude, p.longitude);
  } catch {
    /* pas de position initiale connue */
  }
}

function populateSelectors(data) {
  const opt = (sel, id, label) => {
    const o = document.createElement('option');
    o.value = id;
    o.textContent = label;
    sel.appendChild(o);
  };
  data.vehicles.forEach((v) => {
    const line = data.lines[v.line];
    const label = `${v.label || v.id} — ${line?.name || v.line}`;
    opt(els.selVehicle, v.id, label);
    opt(els.selBoot, v.id, label);
  });
  if (state.vehicleId) {
    els.selVehicle.value = state.vehicleId;
    els.selBoot.value = state.vehicleId;
  }
}

function start(vehicleId) {
  state.vehicleId = vehicleId;
  state.token = els.selToken.value.trim() || state.token;
  localStorage.setItem(TOKEN_KEY, state.token);
  localStorage.setItem('terminal-chauffeur:vehicle', vehicleId);
  els.overlay.classList.add('hidden');
  els.vehicleTitle.textContent = vehicleId;
  initMap();
  connect();
  loadInitialPosition();
  startEmitter();
}

async function init() {
  loadBuffer();
  pruneBuffer();
  renderBuffer();
  els.selToken.value = state.token;

  const urlVehicle = new URLSearchParams(location.search).get('vehicleId');
  const savedVehicle = localStorage.getItem('terminal-chauffeur:vehicle');

  let data;
  try {
    data = await fetchConfig();
  } catch (err) {
    els.connText.textContent = 'Serveur injoignable';
    return;
  }

  populateSelectors(data);

  const vehicleId = urlVehicle || savedVehicle || null;
  if (vehicleId && data.vehicles.some((v) => v.id === vehicleId)) {
    start(vehicleId);
  } else {
    els.overlay.classList.remove('hidden');
  }
}

// ---------- Contrôles ----------
els.btnBoot.addEventListener('click', () => {
  if (!els.selToken.value.trim()) {
    els.connText.textContent = 'Jeton d\'accès requis (voir mint-token.js)';
    return;
  }
  if (els.selBoot.value) start(els.selBoot.value);
});

els.selVehicle.addEventListener('change', (e) => {
  if (!e.target.value) return;
  state.vehicleId = e.target.value;
  localStorage.setItem('terminal-chauffeur:vehicle', state.vehicleId);
  state.vehicleMarker = null;
  state.line = null;
  state.waypoints = [];
  state.sim = { target: 0, dir: 1 };
  state.lastLat = state.lastLng = state.lastSpeed = 0;
  state.pending = [];
  saveBuffer();
  renderBuffer();
  els.lineBadge.textContent = '—';
  els.lineBadge.style.background = '';
  state.socket?.emit('terminal:register', { vehicleId: state.vehicleId });
  loadInitialPosition();
});

els.selInterval.addEventListener('change', (e) => {
  state.intervalMs = parseInt(e.target.value, 10);
  startEmitter();
});

els.selMode.addEventListener('change', (e) => {
  state.mode = e.target.value;
  if (state.mode === 'gps') startGps();
});

els.btnCut.addEventListener('click', () => {
  state.cut = !state.cut;
  if (state.cut) {
    state.socket?.disconnect();
    els.btnCut.textContent = 'Rétablir la connexion';
  } else {
    state.socket?.connect();
    els.btnCut.textContent = 'Simuler une coupure réseau';
  }
});

els.bannerClose.addEventListener('click', () => {
  els.banner.classList.add('hidden');
});

// Le backend relaie aussi sur MQTT command/{id}/announcement : pour le
// prototype web, la réception passe par Socket.IO. Les positions rejouées
// du buffer conservent leur timestamp d'origine (trajectoire cohérente).

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('service-worker.js')
      .catch((err) => console.error('SW enregistrement échoué :', err));
  });
}

init();
