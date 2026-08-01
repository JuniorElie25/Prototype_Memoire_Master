<template>
  <div ref="mapEl" class="map"></div>
</template>

<script setup>
import { onMounted, watch, ref } from 'vue';
import L from 'leaflet';
import { COLORS } from './config.js';

const props = defineProps({
  vehicles: { type: Array, default: () => [] },
  lines: { type: Object, default: () => ({}) },
  history: { type: Array, default: () => [] },
});
const emit = defineEmits(['select']);

const mapEl = ref(null);
let map = null;
let fitted = false;
let historyLayer = null;
const markers = {};

function markerColor(v) {
  return COLORS[v.status] || COLORS.jamais;
}

function popupHtml(v) {
  const line = props.lines[v.line];
  const updated = v.receivedAt
    ? new Date(v.receivedAt).toLocaleTimeString('fr-FR')
    : '—';
  return `
    <b>${v.id}</b> — ${v.label || ''}<br/>
    Ligne : ${line ? `${line.name} (${v.line})` : '—'}<br/>
    Vitesse : ${(v.speed ?? 0).toFixed(1)} km/h<br/>
    État : ${v.status}<br/>
    Maj : ${updated}
  `;
}

function upsert(v) {
  const color = markerColor(v);
  if (markers[v.id]) {
    const m = markers[v.id];
    m.setLatLng([v.latitude, v.longitude]);
    const dot = m.getElement()?.querySelector('.dot');
    if (dot) dot.style.backgroundColor = color;
    m.bindPopup(popupHtml(v));
    return;
  }
  if (v.latitude === undefined || v.longitude === undefined) return;

  const icon = L.divIcon({
    className: 'vehicle-marker',
    html: `<div class="dot" style="background:${color}"></div><div class="label">${v.id}</div>`,
    iconSize: [44, 32],
    iconAnchor: [22, 16],
    popupAnchor: [0, -16],
  });

  const m = L.marker([v.latitude, v.longitude], { icon })
    .addTo(map)
    .bindPopup(popupHtml(v));
  m.on('click', () => emit('select', v.id));
  markers[v.id] = m;
}

function updateMarkers() {
  props.vehicles.forEach(upsert);
  if (!fitted && props.vehicles.some((v) => v.latitude !== undefined)) {
    const withPos = props.vehicles.filter((v) => v.latitude !== undefined);
    if (withPos.length) {
      map.fitBounds(
        withPos.map((v) => [v.latitude, v.longitude]).slice(),
        { padding: [40, 40], maxZoom: 15 }
      );
      fitted = true;
    }
  }
}

function updateHistory() {
  if (historyLayer) {
    historyLayer.remove();
    historyLayer = null;
  }
  const pts = props.history
    .filter((h) => h.latitude !== undefined)
    .map((h) => [h.latitude, h.longitude]);
  if (pts.length >= 2) {
    historyLayer = L.polyline(pts, {
      color: '#9aa4b2',
      weight: 3,
      opacity: 0.85,
      dashArray: '6 6',
    }).addTo(map);
    map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 15 });
  }
}

function flyTo(id) {
  const v = props.vehicles.find((x) => x.id === id);
  if (v && v.latitude !== undefined) {
    map.flyTo([v.latitude, v.longitude], 16);
  }
}

onMounted(() => {
  map = L.map(mapEl.value).setView([5.3364, -4.0266], 13);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
});

watch(() => props.vehicles, updateMarkers, { deep: true });
watch(() => props.history, updateHistory, { deep: true });

defineExpose({ flyTo });
</script>

<style scoped>
.map {
  width: 100%;
  height: 100%;
  min-height: 0;
}
</style>
