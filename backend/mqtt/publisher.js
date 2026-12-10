import mqtt from 'mqtt';
import { mqttClientOptions } from './client-options.js';

// Émetteur MQTT côté serveur : relais des positions du terminal chauffeur
// (transport/{vehicleId}/position) et des annonces opérateur
// (command/{vehicleId}/announcement).
export function createPublisher({ log } = {}) {
  const url = process.env.MQTT_URL || 'mqtts://localhost:8883';

  const client = mqtt.connect(url, {
    clientId: 'prototype-backend-pub',
    clean: true,
    ...mqttClientOptions(),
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
