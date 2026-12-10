import jwt from 'jsonwebtoken';

// Rôles des jetons :
// - driver   : terminal chauffeur embarqué, lié à UN vehicleId (claim vehicleId)
// - operator : dashboard opérateur (envoi de messages aux chauffeurs)
// - viewer   : lecture seule (PWA usager, sondes)
export const ROLES = {
  DRIVER: 'driver',
  OPERATOR: 'operator',
  VIEWER: 'viewer',
};

// Durée de vie par défaut des jetons (réduite de 720 h à 24 h). Pour un
// terminal chauffeur, renouveler le jeton à chaque prise de service ou
// surcharger avec --expires (tools/mint-token.js).
export const DEFAULT_EXPIRES_IN = '24h';

const DEV_FALLBACK_SECRET = 'dev-secret-change-me';

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET non défini et NODE_ENV=production : arrêt.');
  }
  console.warn(
    new Date().toISOString(),
    '[auth] ATTENTION : JWT_SECRET non défini, secret de développement utilisé (ne pas utiliser en production)'
  );
  return DEV_FALLBACK_SECRET;
}

export function signToken(payload, { expiresIn = DEFAULT_EXPIRES_IN } = {}) {
  return jwt.sign(payload, getJwtSecret(), { expiresIn });
}

// Retourne { ok: true, payload } ou { ok: false, error }.
export function verifyToken(token) {
  try {
    return { ok: true, payload: jwt.verify(token, getJwtSecret()) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
