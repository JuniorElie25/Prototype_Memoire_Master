export function toGeoJson(pos) {
  const doc = {
    vehicleId: pos.vehicleId,
    location: {
      type: 'Point',
      coordinates: [pos.longitude, pos.latitude],
    },
    speed: pos.speed ?? 0,
    synced: pos.synced ?? false,
    timestamp: pos.timestamp,
    receivedAt: new Date(),
  };

  if (pos.sentAt !== undefined && pos.sentAt !== null) {
    doc.sentAt = pos.sentAt;
  }

  return doc;
}

export function toApiPosition(doc) {
  const out = {
    vehicleId: doc.vehicleId,
    latitude: doc.location.coordinates[1],
    longitude: doc.location.coordinates[0],
    speed: doc.speed ?? 0,
    synced: doc.synced ?? false,
    timestamp: doc.timestamp,
    receivedAt: doc.receivedAt,
  };

  if (doc.sentAt !== undefined && doc.sentAt !== null) {
    out.sentAt = doc.sentAt;
  }

  return out;
}
