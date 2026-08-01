export function haversine(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const lat1 = toRad(a[0]);
  const lat2 = toRad(b[0]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function routeDistance(waypoints) {
  let total = 0;
  for (let i = 1; i < waypoints.length; i++) {
    total += haversine(waypoints[i - 1], waypoints[i]);
  }
  return total;
}

export function posAlongRoute(waypoints, progressM) {
  const total = routeDistance(waypoints);
  let p = progressM % total;
  if (p < 0) p += total;

  let acc = 0;
  for (let i = 1; i < waypoints.length; i++) {
    const seg = haversine(waypoints[i - 1], waypoints[i]);
    if (acc + seg >= p) {
      const t = (p - acc) / seg;
      return {
        latitude: waypoints[i - 1][0] + (waypoints[i][0] - waypoints[i - 1][0]) * t,
        longitude: waypoints[i - 1][1] + (waypoints[i][1] - waypoints[i - 1][1]) * t,
      };
    }
    acc += seg;
  }
  return { latitude: waypoints[0][0], longitude: waypoints[0][1] };
}
