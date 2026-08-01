import { MongoClient } from 'mongodb';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const dbName = process.env.MONGODB_DB || 'prototype_transport';

let client;

export async function connectMongo() {
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await c.connect();
    const db = c.db(dbName);

    await db.collection('positions').createIndex({ vehicleId: 1, timestamp: -1 });
    await db
      .collection('positions')
      .createIndex({ vehicleId: 1, timestamp: -1 }, { unique: true })
      .catch(async () => {
        // Des doublons préexistants empêchent l'index unique : on
        // conserve l'index simple pour ne pas bloquer le démarrage.
        console.warn(
          new Date().toISOString(),
          '[mongo] doublons préexistants détectés — index unique ignoré'
        );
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
