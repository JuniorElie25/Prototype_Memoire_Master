import { MongoClient } from 'mongodb';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const dbName = process.env.MONGODB_DB || 'prototype_transport';

let client;

export async function connectMongo() {
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await c.connect();
    const db = c.db(dbName);

    // Index unique { vehicleId, timestamp } : c'est lui qui assure le
    // dédoublonnage côté subscriber (erreur 11000). Créé en premier ; si des
    // doublons préexistants empêchent sa création, on avertit fort et on
    // retombe sur un index simple (le dédoublonnage sera alors inopérant).
    await db
      .collection('positions')
      .createIndex({ vehicleId: 1, timestamp: -1 }, { unique: true })
      .catch(async () => {
        console.warn(
          new Date().toISOString(),
          '[mongo] index unique indisponible (doublons préexistants ?) — dédoublonnage DÉSACTIVÉ, index simple créé à la place'
        );
        await db.collection('positions').createIndex({ vehicleId: 1, timestamp: -1 });
      });
    await db.collection('positions').createIndex({ location: '2dsphere' });

    client = c;
    return db;
  } catch (err) {
    try {
      await c.close();
    } catch {}
    throw err;
  }
}

export function getClient() {
  return client;
}
