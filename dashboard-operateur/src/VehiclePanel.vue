<template>
  <aside class="panel">
    <div class="filters">
      <select v-model="lineFilter" title="Filtrer par ligne">
        <option value="">Toutes les lignes</option>
        <option v-for="(l, key) in lines" :key="key" :value="key">{{ l.name }}</option>
      </select>
      <select v-model="statusFilter" title="Filtrer par état">
        <option value="">Tous les états</option>
        <option value="normal">Normal</option>
        <option value="retard">Retard</option>
        <option value="coupure">Coupure</option>
      </select>
    </div>

    <ul class="list">
      <li
        v-for="v in filtered"
        :key="v.id"
        class="item"
        :class="[v.status, { active: v.id === selected }]"
        @click="$emit('select', v.id)"
      >
        <span class="badge" :style="{ background: colorOf(v) }">{{ v.id }}</span>
        <div class="info">
          <div class="row">
            <b>{{ v.label || v.id }}</b>
            <small>{{ v.line }}</small>
          </div>
          <div class="row muted">
            {{ (v.speed ?? 0).toFixed(1) }} km/h
            · retard {{ fmtDelay(v.ageMs) }}
            · {{ v.status }}
          </div>
        </div>
        <div class="msg" @click.stop>
          <input
            v-model="draft[v.id]"
            @keydown.enter="send(v.id)"
            placeholder="Message au chauffeur…"
          />
          <button :disabled="!draft[v.id]?.trim()" @click="send(v.id)">
            {{ sent[v.id] ? '✓' : 'Envoyer' }}
          </button>
        </div>
      </li>
    </ul>

    <p v-if="!filtered.length" class="empty">Aucun véhicule ne correspond au filtre.</p>

    <div v-if="selected" class="history">
      <div class="history-head">
        <b>Historique — {{ selected }}</b>
        <button class="link" @click="$emit('clearHistory')">Fermer</button>
      </div>
      <p class="muted small">
        Positions archivées ({{ history.length }}) — tracées sur la carte.
      </p>
      <ul class="hist-list">
        <li v-for="(h, i) in history" :key="i">
          <span class="mono">{{ fmtTime(h.timestamp) }}</span>
          <span>{{ (h.speed ?? 0).toFixed(1) }} km/h</span>
        </li>
      </ul>
    </div>
  </aside>
</template>

<script setup>
import { ref, computed } from 'vue';
import { COLORS, SERVER, OPERATOR_TOKEN } from './config.js';

const props = defineProps({
  vehicles: { type: Array, default: () => [] },
  lines: { type: Object, default: () => ({}) },
  selected: { type: String, default: null },
  history: { type: Array, default: () => [] },
});
defineEmits(['select', 'clearHistory']);

const lineFilter = ref('');
const statusFilter = ref('');

const draft = ref({});
const sent = ref({});

async function send(id) {
  const text = (draft.value[id] || '').trim();
  if (!text) return;
  try {
    const res = await fetch(`${SERVER}/api/vehicles/${id}/message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Route d'écriture protégée : jeton JWT rôle operator (401/403 sinon)
        ...(OPERATOR_TOKEN ? { Authorization: `Bearer ${OPERATOR_TOKEN}` } : {}),
      },
      body: JSON.stringify({ text, operator: 'Opérateur' }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    draft.value[id] = '';
    sent.value[id] = Date.now();
    setTimeout(() => delete sent.value[id], 2000);
  } catch (err) {
    console.error('Envoi du message :', err);
  }
}

function fmtTime(ts) {
  return ts ? new Date(ts).toLocaleTimeString('fr-FR') : '—';
}

const filtered = computed(() => {
  return props.vehicles.filter((v) => {
    if (lineFilter.value && v.line !== lineFilter.value) return false;
    if (statusFilter.value && v.status !== statusFilter.value) return false;
    return true;
  });
});

function colorOf(v) {
  return COLORS[v.status] || COLORS.jamais;
}

function fmtDelay(ageMs) {
  if (ageMs === null || ageMs === undefined) return '—';
  const s = Math.floor(ageMs / 1000);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}
</script>

<style scoped>
.panel {
  background: var(--card);
  border-left: 1px solid rgba(255, 255, 255, 0.08);
  overflow-y: auto;
  padding: 12px;
}

.filters {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 12px;
}

.filters select {
  background: var(--bg);
  color: var(--text);
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 8px;
  font-size: 0.85rem;
}

.list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  background: var(--bg);
  border-radius: 8px;
  padding: 10px;
  border-left: 4px solid transparent;
  cursor: pointer;
  transition: transform 0.1s;
}

.item:hover {
  transform: translateX(2px);
}

.item.normal {
  border-left-color: #22c55e;
}

.item.retard {
  border-left-color: #f59e0b;
}

.item.coupure {
  border-left-color: #ef4444;
}

.badge {
  color: #fff;
  font-weight: 700;
  font-size: 0.75rem;
  padding: 4px 8px;
  border-radius: 6px;
  min-width: 36px;
  text-align: center;
}

.info {
  flex: 1;
  min-width: 0;
}

.row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 0.85rem;
}

.row.muted {
  color: var(--muted);
  font-size: 0.78rem;
  margin-top: 2px;
}

.empty {
  color: var(--muted);
  font-size: 0.85rem;
  text-align: center;
  padding: 20px 0;
}

.item.active {
  outline: 2px solid var(--accent, #00a693);
}

.msg {
  display: flex;
  gap: 6px;
  margin-top: 8px;
  width: 100%;
  flex-basis: 100%;
}

.msg input {
  flex: 1;
  min-width: 0;
  background: var(--bg);
  color: var(--text);
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 0.78rem;
}

.msg button {
  background: var(--accent, #00a693);
  color: #06121a;
  border: none;
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 0.75rem;
  font-weight: 700;
  cursor: pointer;
  flex: none;
}

.msg button:disabled {
  opacity: 0.45;
  cursor: default;
}

.history {
  margin-top: 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  padding-top: 10px;
}

.history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 0.85rem;
  margin-bottom: 4px;
}

.link {
  background: none;
  border: none;
  color: var(--muted);
  font-size: 0.75rem;
  cursor: pointer;
  padding: 0;
}

.muted.small {
  color: var(--muted);
  font-size: 0.72rem;
  margin-bottom: 6px;
}

.hist-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 220px;
  overflow-y: auto;
}

.hist-list li {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  font-size: 0.75rem;
  padding: 4px 8px;
  background: var(--bg);
  border-radius: 6px;
}

.mono {
  font-family: "JetBrains Mono", ui-monospace, monospace;
}

@media (max-width: 860px) {
  .panel {
    border-left: none;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }
  .filters {
    flex-direction: row;
  }
  .filters select {
    flex: 1;
  }
  .item {
    padding: 12px;
  }
}
</style>
