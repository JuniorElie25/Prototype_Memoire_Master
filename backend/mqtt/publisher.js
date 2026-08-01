import mqtt from 'mqtt';

// Émetteur MQTT côté serveur : relais des positions du terminal chauffeur
// (transport/{vehicleId}/position) et des annonces opérateur
// (command/{vehicleId}/announcement).
export function createPublisher({ log } = {}) {
  const url = process.env.MQTT_URL || 'mqtt://localhost:1883';

  const client = mqtt.connect(url, {
    clientId: 'prototype-backend-pub',
    clean: true,
    keepalive: 60,
    reconnectPeriod: 10000,
    protocolVersion: 4,
  });

  const publish = (topic, payload, opts = {}) =>
    new Promise((resolve, reject) => {
      client.publish(topic, payload, { qos: 1, ...opts }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

  client.on('connect', () => log?.(`[mqtt-pub] connecté à ${url}`));
  client.on('error', (err) => log?.(`[mqtt-pub] erreur : ${err.message}`));

  return { client, publish };
}
