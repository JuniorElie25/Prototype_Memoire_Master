// Mint de jetons JWT pour le prototype.
// Usage :
//   node tools/mint-token.js --role driver   --vehicle V1
//   node tools/mint-token.js --role operator
//   node tools/mint-token.js --role viewer   [--expires 24h]  (défaut : 24h)
// Le secret est lu dans JWT_SECRET (voir .env.example).

import { signToken, ROLES, DEFAULT_EXPIRES_IN } from '../auth/jwt.js';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : def;
};

const role = arg('--role');
const vehicleId = arg('--vehicle');
const expiresIn = arg('--expires', DEFAULT_EXPIRES_IN);

if (!role || !Object.values(ROLES).includes(role)) {
  console.error(`Rôle invalide. Choisir parmi : ${Object.values(ROLES).join(', ')}`);
  process.exit(1);
}
if (role === ROLES.DRIVER && !vehicleId) {
  console.error('Un jeton driver exige --vehicle <ID> (ex. V1).');
  process.exit(1);
}

const payload = { role };
if (role === ROLES.DRIVER) payload.vehicleId = vehicleId;

const token = signToken(payload, { expiresIn });

console.log('Jeton minté (à conserver précieusement) :');
console.log(token);
console.log('');
if (role === ROLES.DRIVER) {
  console.log(`Usage terminal chauffeur : saisir ce jeton pour le véhicule ${vehicleId}.`);
  console.log('Le terminal ne pourra s\'enregistrer/émettre que pour ce véhicule.');
} else if (role === ROLES.OPERATOR) {
  console.log('Usage dashboard : VITE_OPERATOR_TOKEN=<jeton>, ou header Authorization: Bearer <jeton>.');
} else {
  console.log('Usage PWA usager / sonde : jeton lecture seule (viewer).');
}
