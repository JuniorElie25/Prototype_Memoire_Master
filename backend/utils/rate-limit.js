// Limitation de débit minimale (fenêtre fixe, en mémoire, sans dépendance).
//
// Portée prototype : un seul processus Node, compteurs perdus au redémarrage,
// clé = adresse IP (derrière un reverse proxy, activer `trust proxy` côté
// Express ou clé sur l'en-tête de confiance). Ce n'est pas une protection
// contre un déni de service distribué ; elle borne l'abus par client unique
// (inondation de Socket.IO, spam de messages aux chauffeurs, essais de jetons).

export function createRateLimiter({ windowMs, max, now = () => Date.now() }) {
  const hits = new Map(); // clé -> { count, resetAt }
  let lastSweep = now();

  return {
    hit(key) {
      const t = now();
      if (t - lastSweep > windowMs) {
        for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
        lastSweep = t;
      }
      let e = hits.get(key);
      if (!e || e.resetAt <= t) {
        e = { count: 0, resetAt: t + windowMs };
        hits.set(key, e);
      }
      e.count++;
      return {
        allowed: e.count <= max,
        remaining: Math.max(0, max - e.count),
        retryAfterMs: Math.max(0, e.resetAt - t),
      };
    },
    forget(key) {
      hits.delete(key);
    },
    get size() {
      return hits.size;
    },
  };
}

// Middleware Express : 429 + Retry-After au-delà du seuil.
export function expressRateLimit(limiter, keyFn = (req) => req.ip) {
  return (req, res, next) => {
    const r = limiter.hit(keyFn(req) || 'inconnu');
    if (!r.allowed) {
      res.set('Retry-After', String(Math.ceil(r.retryAfterMs / 1000)));
      return res.status(429).json({ error: 'trop de requêtes, réessayer plus tard' });
    }
    next();
  };
}

const envInt = (name, def) => {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : def;
};

// Seuils par défaut, surchargeables par variables d'environnement.
export function rateLimitsFromEnv() {
  return {
    // Ensemble de l'API REST, par IP
    api: createRateLimiter({
      windowMs: 60_000,
      max: envInt('RATE_LIMIT_API_MAX', 300),
    }),
    // POST /api/vehicles/:id/message, par IP (appliqué avant l'authentification)
    message: createRateLimiter({
      windowMs: 60_000,
      max: envInt('RATE_LIMIT_MESSAGE_MAX', 10),
    }),
    // Handshakes Socket.IO, par IP
    socketConnect: createRateLimiter({
      windowMs: 60_000,
      max: envInt('RATE_LIMIT_SOCKET_CONNECT_MAX', 30),
    }),
    // terminal:position, par connexion (émission nominale : 1 / 30 s)
    socketPosition: createRateLimiter({
      windowMs: 10_000,
      max: envInt('RATE_LIMIT_SOCKET_POSITION_MAX', 10),
    }),
  };
}
