<template>
  <div class="app">
    <header>
      <h1>Dashboard opérateur — Suivi des véhicules</h1>
      <div class="stats">
        <span class="stat">Véhicules <b>{{ counts.total }}</b></span>
        <span class="stat stat-ok"><span class="stat-dot"></span> En service <b>{{ counts.online }}</b></span>
        <span class="stat stat-warn"><span class="stat-dot"></span> Retards <b>{{ counts.delayed }}</b></span>
        <span class="stat stat-danger"><span class="stat-dot"></span> Coupures <b>{{ counts.cut }}</b></span>
        <span class="stat">
          Broker <b :class="brokerOn ? 'chip-ok' : 'chip-danger'">{{ brokerOn ? 'UP' : 'DOWN' }}</b>
        </span>
        <span class="stat">
          Socket <b :class="socketConnected ? 'chip-ok' : 'chip-danger'">{{ socketConnected ? 'connecté' : 'déconnecté' }}</b>
        </span>
      </div>
    </header>

    <main>
      <MapView ref="mapView" :vehicles="vehicles" :lines="lines" :history="history" @select="onSelect" />
      <VehiclePanel
        :vehicles="vehicles"
        :lines="lines"
        :selected="selected"
        :history="history"
        @select="onSelect"
        @clear-history="clearHistory"
      />
    </main>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import MapView from './MapView.vue';
import VehiclePanel from './VehiclePanel.vue';
import { socket, onPosition, onStatus } from './services/socket.js';
import { statusOf, SERVER } from './config.js';

const mapView = ref(null);

const lines = ref({});
const meta = ref(new Map());
const lastPositions = ref(new Map());
const now = ref(Date.now());

const brokerOn = ref(false);
const socketConnected = ref(socket.connected);
const counts = ref({ total: 0, online: 0, delayed: 0, cut: 0 });

const selected = ref(null);
const history = ref([]);

const vehicles = computed(() => {
  const arr = [];
  for (const [id, m] of meta.value) {
    const p = lastPositions.value.get(id);
    if (!p) {
      arr.push({
        id,
        line: m.line,
        label: m.label,
        status: 'jamais',
        speed: 0,
        ageMs: null,
      });
      continue;
    }
    arr.push({
      id,
      line: m.line,
      label: m.label,
      latitude: p.latitude,
      longitude: p.longitude,
      speed: p.speed,
      receivedAt: p.receivedAt,
      ageMs: now.value - new Date(p.receivedAt).getTime(),
      status: statusOf(p.receivedAt),
    });
  }
  return arr;
});

function onSelect(id) {
  selected.value = id;
  mapView.value?.flyTo(id);
  loadHistory(id);
}

function clearHistory() {
  selected.value = null;
  history.value = [];
}

async function loadHistory(id) {
  try {
    const res = await fetch(`${SERVER}/api/vehicles/${id}/history?limit=80`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    // Ordre chronologique pour le tracé sur la carte.
    history.value = data.slice().reverse();
  } catch (err) {
    console.error('Historique :', err);
    history.value = [];
  }
}

async function loadConfig() {
  try {
    const res = await fetch(`${SERVER}/api/vehicles`);
    const data = await res.json();
    lines.value = data.lines;
    const m = new Map();
    data.vehicles.forEach((v) => m.set(v.id, v));
    meta.value = m;
    counts.value.total = data.vehicles.length;
  } catch (err) {
    console.error('Config :', err);
  }
}

async function loadPositions() {
  try {
    const res = await fetch(`${SERVER}/api/vehicles/positions`);
    const data = await res.json();
    const m = new Map(lastPositions.value);
    data.forEach((p) => m.set(p.vehicleId, p));
    lastPositions.value = m;
  } catch (err) {
    console.error('Positions :', err);
  }
}

let tickTimer;

onMounted(() => {
  loadConfig();
  loadPositions();

  onPosition((p) => {
    const m = new Map(lastPositions.value);
    m.set(p.vehicleId, p);
    lastPositions.value = m;
  });

  onStatus((s) => {
    brokerOn.value = s.broker;
    if (s.counts) counts.value = s.counts;
  });

  socket.on('connect', () => (socketConnected.value = true));
  socket.on('disconnect', () => (socketConnected.value = false));

  tickTimer = setInterval(() => {
    now.value = Date.now();
  }, 5000);
});

onUnmounted(() => {
  clearInterval(tickTimer);
});
</script>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
}

header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 16px;
  background: var(--card);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

h1 {
  font-size: 1.05rem;
  font-weight: 600;
}

.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 0.85rem;
}

.stat b {
  font-weight: 700;
}

.stat-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
  margin-right: 5px;
}

.stat-ok .stat-dot {
  background: #22c55e;
}

.stat-warn .stat-dot {
  background: #f59e0b;
}

.stat-danger .stat-dot {
  background: #ef4444;
}

.stat-ok b,
.chip-ok {
  color: #22c55e;
}

.stat-warn b {
  color: #f59e0b;
}

.stat-danger b,
.chip-danger {
  color: #ef4444;
}

main {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr 340px;
  min-height: 0;
}

@media (max-width: 860px) {
  h1 {
    font-size: 0.95rem;
  }
  .stats {
    font-size: 0.78rem;
    gap: 8px 12px;
  }
  main {
    grid-template-columns: 1fr;
    grid-template-rows: 55vh 1fr;
  }
}

@media (max-width: 420px) {
  header {
    padding: 10px 12px;
  }
  main {
    grid-template-rows: 45vh 1fr;
  }
}
</style>
