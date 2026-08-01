import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const raw = JSON.parse(
  readFileSync(path.join(__dirname, '../../config/vehicles.json'), 'utf8')
);

export const vehicleConfig = raw;
export const vehiclesById = Object.fromEntries(
  raw.vehicles.map((v) => [v.id, v])
);
