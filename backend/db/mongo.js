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
    // dédoublonnage côté subscriber (erreur 11000). Il est OBLIGATOIRE : sans
    // lui, l'écriture systématique des messages hors ordre créerait des
    // doublons et l'hypothèse « sans duplication » ne serait plus vérifiable.
    // Si la création échoue (doublons préexistants, droits insuffisants...),
    // le démarrage est interrompu (erreur fatale, non rejouée par le serveur).
    try {
      await db
        .collection('positions')
        .createIndex({ vehicleId: 1, timestamp: -1 }, { unique: true });
    } catch (err) {
      const fatal = new Error(
        `index unique { vehicleId, timestamp } impossible à créer : ${err.message}. ` +
          'Supprimer les doublons existants (ou la collection de test) puis relancer.'
      );
      fatal.fatal = true;
      throw fatal;
    }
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
