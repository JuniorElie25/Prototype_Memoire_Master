import { verifyToken } from '../../auth/jwt.js';

// Middleware Express : exige un jeton JWT valide dans
// `Authorization: Bearer <token>`. Pose `req.auth = payload`.
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ error: 'jeton manquant (Authorization: Bearer <token>)' });
  }
  const { ok, payload, error } = verifyToken(token);
  if (!ok) {
    return res.status(401).json({ error: `jeton invalide : ${error}` });
  }
  req.auth = payload;
  next();
}

// Middleware Express : exige un rôle particulier (ex. 'operator').
export function requireRole(role) {
  return (req, res, next) => {
    if (req.auth?.role !== role) {
      return res.status(403).json({ error: `rôle requis : ${role}` });
    }
    next();
  };
}
