# Terminal embarqué Android (référence)

Application Android (Kotlin) du prototype : terminal embarqué qui collecte le
GPS et publie les positions via MQTT avec un buffer local **store-and-forward**.

> Ce dossier contient l'architecture de référence et des extraits de code.
> L'application complète se compile avec Android Studio (minSdk 26, cible
> Android 12) — SDK Maps/FusedLocation et bibliothèque Paho MQTT requises.

## Composants

| Classe | Rôle |
|---|---|
| `MainActivity` | Écran de démarrage, demande des permissions (ACCESS_FINE_LOCATION, POST_NOTIFICATIONS), démarre le service |
| `GpsCollector` | `FusedLocationProviderClient`, relevé toutes les 30 s (arrière-plan via Foreground Service) |
| `LocalDatabase` | Buffer SQLite : table `pending` (`synced=0`), passage à `synced=1` après envoi |
| `MqttClient` | Paho `MqttAndroidClient`, QoS 1, `cleanSession=false`, keep-alive 60 s, reconnexion 10 s |
| `SyncService` | Publie le buffer au démarrage et à chaque reconnexion (flush) |

## Flux

```
GPS (30 s) ──▶ Message JSON ──▶ SQLite (synced=false)
                                    │ publication MQTT QoS 1 (transport/{vehicleId}/position)
                                    ▼
                            broker Mosquitto
                                    │ ack PUBACK
                                    ▼
                            SQLite : synced=true (suppression différée)
reconnexion (10 s) ──▶ flush : rejoue les messages synced=false
                       avec leur timestamp d'origine (synced=true)
```

## Message publié

```json
{
  "vehicleId": "V1",
  "latitude": 5.3364,
  "longitude": -4.0266,
  "timestamp": "2026-07-31T10:00:00.000Z",
  "speed": 34.5,
  "synced": false
}
```

## Extrait — schéma SQLite

```sql
CREATE TABLE IF NOT EXISTS pending (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_pending_synced ON pending(synced);
```

## Extrait — client MQTT (Paho)

```kotlin
val client = MqttAndroidClient(context, "tcp://192.168.1.10:1883", "vehicule-V1")
client.connect(
  MqttConnectOptions().apply {
    isCleanSession = false          // session persistée côté broker
    keepAliveInterval = 60          // secondes
    connectionTimeout = 10
    isAutomaticReconnect = true     // reconnexion auto
  },
  null,
  object : IMqttActionListener {
    override fun onSuccess(asyncActionToken: IMqttToken?) {
      // flush du buffer SQLite (messages synced = false)
      syncService.flush()
    }
    override fun onFailure(token: IMqttToken?, exception: Throwable) {
      // programmé : réessai à la reconnexion
    }
  }
)
```

## Publication avec QoS 1 + confirmation

```kotlin
client.publish(topic, MqttMessage(payload).apply {
  qos = 1
  isRetained = false
}, null, object : IMqttActionListener {
  override fun onSuccess(token: IMqttToken?) {
    database.markSynced(id)   // synced = true
  }
  override fun onFailure(token: IMqttToken?, exception: Throwable) {
    // le message reste dans le buffer, nouvel essai plus tard
  }
})
```

## Dépendances (build.gradle.kts)

```kotlin
dependencies {
  implementation("org.eclipse.paho:org.eclipse.paho.client.mqttv3:1.2.5")
  implementation("org.eclipse.paho:org.eclipse.paho.android.service:1.1.1")
  implementation("com.google.android.gms:play-services-location:21.0.1")
  implementation("androidx.work:work-runtime-ktx:2.9.0")
}
```
