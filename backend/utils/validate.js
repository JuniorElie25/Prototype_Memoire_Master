export function validatePosition(msg) {
  const errors = [];
  const MAX_FUTURE_SKEW_MS = 60_000;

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
