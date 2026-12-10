export const SERVER =
  import.meta.env.VITE_SERVER ||
  (location.hostname === 'localhost' || location.hostname === '127.0.0.1'
    ? 'http://localhost:3001'
    : location.origin);

// Jeton JWT opérateur (Socket.IO + envoi de messages REST).
// Minté côté serveur : node backend/tools/mint-token.js --role operator
export const OPERATOR_TOKEN = import.meta.env.VITE_OPERATOR_TOKEN || '';

export const STATUS = {
  NORMAL: 'normal',
  DELAYED: 'retard',
  CUT: 'coupure',
  NEVER: 'jamais',
};

export const THRESHOLDS = {
  normal: 45_000, // ms depuis la dernière position reçue
  delayed: 180_000,
};

export const COLORS = {
  normal: '#22c55e',
  retard: '#f59e0b',
  coupure: '#ef4444',
  jamais: '#9aa4b2',
};

export function statusOf(receivedAt) {
  const age = Date.now() - new Date(receivedAt).getTime();
  if (age <= THRESHOLDS.normal) return STATUS.NORMAL;
  if (age <= THRESHOLDS.delayed) return STATUS.DELAYED;
  return STATUS.CUT;
}

export function delayOf(receivedAt) {
  return Math.max(0, Date.now() - new Date(receivedAt).getTime());
}
