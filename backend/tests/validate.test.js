import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePosition,
  MAX_FUTURE_SKEW_MS,
  MAX_PAST_SKEW_MS,
} from '../utils/validate.js';

const base = {
  vehicleId: 'V1',
  latitude: 5.3364,
  longitude: -4.0266,
  timestamp: new Date().toISOString(),
  speed: 30,
};

test('position valide acceptée', () => {
  const { ok, errors } = validatePosition({ ...base });
  assert.equal(ok, true, (errors || []).join(', '));
});

test('timestamp à plus de 24 h dans le passé est rejeté (anti-injection historique)', () => {
  const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  const { ok, errors } = validatePosition({ ...base, timestamp: old });
  assert.equal(ok, false);
  assert.ok(errors.some((e) => e.includes('trop ancien')));
});

test('timestamp à 1 h dans le passé reste accepté (rejeu store-and-forward S3)', () => {
  const recent = new Date(Date.now() - 3600 * 1000).toISOString();
  const { ok } = validatePosition({ ...base, timestamp: recent });
  assert.equal(ok, true);
});

test('timestamp à plus de 60 s dans le futur est rejeté', () => {
  const future = new Date(Date.now() + MAX_FUTURE_SKEW_MS + 5000).toISOString();
  const { ok, errors } = validatePosition({ ...base, timestamp: future });
  assert.equal(ok, false);
  assert.ok(errors.some((e) => e.includes('futur')));
});

test('constantes de dérive exportées : 60 s futur, 24 h passé', () => {
  assert.equal(MAX_FUTURE_SKEW_MS, 60_000);
  assert.equal(MAX_PAST_SKEW_MS, 24 * 3600 * 1000);
});

test('coordonnées invalides rejetées', () => {
  const { ok } = validatePosition({ ...base, latitude: 999 });
  assert.equal(ok, false);
});
