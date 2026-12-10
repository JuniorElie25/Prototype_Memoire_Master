import { readFileSync } from 'node:fs';

// Options communes des clients MQTT du backend.
// - MQTT_USERNAME / MQTT_PASSWORD : identifiants (broker avec allow_anonymous false).
// - MQTT_CA_FILE : certificat CA pour vérifier le broker en mqtts:// (TLS 8883).
export function mqttClientOptions(extra = {}) {
  const opts = {
    keepalive: 60,
    reconnectPeriod: 10000,
    protocolVersion: 4,
    ...extra,
  };
  if (process.env.MQTT_USERNAME) {
    opts.username = process.env.MQTT_USERNAME;
    opts.password = process.env.MQTT_PASSWORD || '';
  }
  if (process.env.MQTT_CA_FILE) {
    opts.ca = readFileSync(process.env.MQTT_CA_FILE);
    opts.rejectUnauthorized = true;
  }
  return opts;
}
