/**
 * Delivery ETA model (documented in ARCHITECTURE.md):
 *   road_km        = haversine_km * ROAD_FACTOR        (streets are not straight lines)
 *   travel_minutes = ceil(road_km / RIDER_KMPH * 60) + HANDOFF_MINUTES
 *   eta_minutes    = prep_minutes + travel_minutes      (for a cart: max prep across items)
 */
export const ROAD_FACTOR = 1.3;
export const RIDER_KMPH = 25;
export const HANDOFF_MINUTES = 3;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function travelMinutes(distanceKm: number): number {
  return Math.ceil(((distanceKm * ROAD_FACTOR) / RIDER_KMPH) * 60) + HANDOFF_MINUTES;
}

export function etaMinutes(prepMinutes: number, distanceKm: number): number {
  return prepMinutes + travelMinutes(distanceKm);
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Is HH:MM (IST) inside an "HH:MM-HH:MM" window? Handles windows past midnight ("18:00-02:00"). */
export function isWithinHours(openHours: string, now = new Date()): boolean {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(openHours.trim());
  if (!m) return true;
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const open = Number(m[1]) * 60 + Number(m[2]);
  const close = Number(m[3]) * 60 + Number(m[4]);
  return open <= close ? minutes >= open && minutes < close : minutes >= open || minutes < close;
}
