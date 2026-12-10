// Dérive d'horloge acceptée : 60 s dans le futur (horloge légèrement en
// avance), 24 h dans le passé (rejeu store-and-forward légitime après une
// longue coupure ; au-delà, on refuse pour éviter l'injection de fausses
// positions historiques).
export const MAX_FUTURE_SKEW_MS = 60_000;
export const MAX_PAST_SKEW_MS = 24 * 3600 * 1000;

export function validatePosition(msg) {
  const errors = [];

  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { ok: false, errors: ['Message non objet'] };
  }

  if (typeof msg.vehicleId !== 'string' || !msg.vehicleId.trim()) {
    errors.push('vehicleId manquant');
  }

  if (
    typeof msg.latitude !== 'number' ||
    msg.latitude < -90 ||
    msg.latitude > 90
  ) {
    errors.push('latitude invalide');
  }

  if (
    typeof msg.longitude !== 'number' ||
    msg.longitude < -180 ||
    msg.longitude > 180
  ) {
    errors.push('longitude invalide');
  }

  const ts = new Date(msg.timestamp);
  if (isNaN(ts.getTime())) {
    errors.push('timestamp invalide');
  }

  if (ts.getTime() - Date.now() > MAX_FUTURE_SKEW_MS) {
    errors.push('timestamp dans le futur (horloge incohérente)');
  }

  if (Date.now() - ts.getTime() > MAX_PAST_SKEW_MS) {
    errors.push('timestamp trop ancien (> 24 h dans le passé)');
  }

  if (msg.speed !== undefined && (typeof msg.speed !== 'number' || msg.speed < 0)) {
    errors.push('speed invalide');
  }

  if (Number(msg.latitude) === 0 && Number(msg.longitude) === 0) {
    errors.push('coordonnées 0,0 (GPS non fixé)');
  }

  if (errors.length) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: { ...msg, timestamp: ts },
  };
}
