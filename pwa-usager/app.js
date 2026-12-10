'use strict';

// URL du serveur de traitement : si la PWA est servie sur le port 3001
// (ou en https), on utilise la même origine, sinon on pointe sur le backend.
const HOST = location.hostname || 'localhost';
const SAME_ORIGIN = location.protocol === 'https:' || location.port === '3001';
const SERVER = SAME_ORIGIN ? location.origin : `http://${HOST}:3001`;

// Jeton JWT lecture seule (rôle viewer) pour le handshake Socket.IO :
//   node backend/tools/mint-token.js --role viewer
// (la PWA usager reste en lecture seule ; les écritures sont réservées
//  au rôle operator côté dashboard.)
const VIEWER_TOKEN = ''; // TODO: renseigner le jeton viewer minté

const STALE_MS = 120000;
const WARN_MS = 45000;
const ERR_MS = 180000;
const REFRESH_MS = 15000;

const lines = new Map();
const markers = new Map();
const lastSeen = new Map();
const lineLayers = new Map();

const connDot = document.getElementById('conn-dot');
const connText = document.getElementById('conn-text');
const legendEl = document.getElementById('legend');

const map = L.map('map').setView([5.3364, -4.0266], 13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution:
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);

function setConnection(state, text) {
  connDot.className = 'dot ' + state;
  connText.textContent = text;
}

function lineColor(lineId) {
  return lines.get(lineId)?.color || '#64748b';
}

function buildLegend() {
  legendEl.innerHTML = '';
  for (const [id, line] of lines) {
    const item = document.createElement('span');
    item.className = 'item';
    item.innerHTML = `<span class="swatch" style="background:${line.color}"></span>${line.name}`;
    legendEl.appendChild(item);
  }
}

function drawLines() {
  for (const layer of lineLayers.values()) layer.remove();
  lineLayers.clear();
  for (const [id, line] of lines) {
    if (!line.waypoints?.length) continue;
    lineLayers.set(
      id,
      L.polyline(line.waypoints, {
        color: line.color,
        weight: 3,
        opacity: 0.55,
      }).addTo(map)
    );
  }
}

function stateOf(vehicle) {
  const ref = new Date(vehicle.receivedAt || vehicle.timestamp || Date.now()).getTime();
  const age = Date.now() - ref;
  if (age > ERR_MS) return 'err';
  if (age > WARN_MS) return 'warn';
  return 'ok';
}

function refOf(vehicle) {
  return new Date(vehicle.receivedAt || vehicle.timestamp || Date.now()).getTime();
}

function setDotState(el, age) {
  el.classList.toggle('stale', age > STALE_MS);
  el.classList.toggle('ok', age <= WARN_MS);
  el.classList.toggle('warn', age > WARN_MS && age <= ERR_MS);
  el.classList.toggle('err', age > ERR_MS);
}

function popupHtml(vehicle, line) {
  const speed = (vehicle.speed ?? 0).toFixed(1);
  const lineName = line ? `${line.name} (${line.id})` : '—';
  const updated = new Date(vehicle.receivedAt || vehicle.timestamp).toLocaleTimeString('fr-FR');
  return `
    <b>${vehicle.vehicleId}</b><br/>
    Ligne : ${lineName}<br/>
    Vitesse : ${speed} km/h<br/>
    Dernière maj : ${updated}
  `;
}

function upsertMarker(vehicle) {
  const line = lines.get(vehicle.line);
  const color = lineColor(vehicle.line);
  const existing = markers.get(vehicle.vehicleId);
  const ref = refOf(vehicle);
  lastSeen.set(vehicle.vehicleId, ref);

  if (existing) {
    existing.setLatLng([vehicle.latitude, vehicle.longitude]);
    existing.getPopup()?.setContent(popupHtml(vehicle, line));
    const dot = existing.getElement()?.querySelector('.dot');
    if (dot) setDotState(dot, Date.now() - ref);
    return existing;
  }

  const icon = L.divIcon({
    className: 'vehicle-marker',
    html: `<div class="dot ${stateOf(vehicle)}" style="background:${color}"></div><div class="label">${vehicle.vehicleId}</div>`,
    iconSize: [44, 32],
    iconAnchor: [22, 16],
    popupAnchor: [0, -16],
  });

  const marker = L.marker([vehicle.latitude, vehicle.longitude], { icon })
    .addTo(map)
    .bindPopup(popupHtml(vehicle, line));
  markers.set(vehicle.vehicleId, marker);
  return marker;
}

function markStale() {
  const now = Date.now();
  for (const [id, marker] of markers) {
    const ref = lastSeen.get(id);
    if (ref === undefined) continue;
    const dot = marker.getElement()?.querySelector('.dot');
    if (!dot) continue;
    setDotState(dot, now - ref);
  }
}

async function init() {
  try {
    const res = await fetch(`${SERVER}/api/vehicles`);
    const data = await res.json();
    for (const [id, line] of Object.entries(data.lines)) {
      lines.set(id, line);
    }
    buildLegend();
    drawLines();

    const posRes = await fetch(`${SERVER}/api/vehicles/positions`);
    const positions = await posRes.json();
    positions.forEach(upsertMarker);
  } catch (err) {
    console.error('Erreur de chargement initial :', err);
  }
}

// ---------- Socket.IO ----------
const socket = io(SERVER, {
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionDelayMax: 10000,
  auth: { token: VIEWER_TOKEN }, // middleware JWT côté serveur
});

socket.on('connect', () => setConnection('online', 'Serveur connecté'));
socket.on('disconnect', () => setConnection('offline', 'Serveur déconnecté — reconnexion...'));
socket.on('position:update', upsertMarker);
socket.on('system:status', () => setConnection('online', 'Serveur connecté'));

// Marquage des véhicules devenus inactifs
setInterval(markStale, REFRESH_MS);

// Enregistrement du service worker (cache des ressources statiques)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('service-worker.js')
      .catch((err) => console.error('SW enregistrement échoué :', err));
  });
}

init();
