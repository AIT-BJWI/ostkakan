// Externa tjänster: ruttberäkning (Valhalla) och platssökning (Photon), båda på OpenStreetMap-data.
// Byt adresserna här om du vill köra egna servrar.
import { decodePolyline } from './geo.js';

const ROUTE_URL = 'https://valhalla1.openstreetmap.de/route';
const SEARCH_URL = 'https://photon.komoot.io/api/';
const MAX_LOCATIONS = 10;   // tjänstens gräns per anrop

const cache = new Map();
const key = (a, b, h, t) => [a.lat, a.lon, b.lat, b.lon, h, t].join();
export const seedLegs = legs => legs?.forEach(l => cache.set(l.key, l));

/** En etapp per par av punkter. Bara etapper som ändrats hämtas på nytt. */
export async function calculateLegs(points, avoidHighways, avoidTolls, isCurrent) {
  const keys = points.slice(1).map((p, i) => key(points[i], p, avoidHighways, avoidTolls));
  for (let i = 0; i < keys.length; i++) {
    if (cache.has(keys[i])) continue;
    let end = i + 1;
    while (end < keys.length && !cache.has(keys[end]) && end - i < MAX_LOCATIONS - 1) end++;
    const legs = await fetchLegs(points.slice(i, end + 1), avoidHighways, avoidTolls);
    legs.forEach((leg, n) => cache.set(keys[i + n], { ...leg, key: keys[i + n] }));
    if (!isCurrent()) return null;
    i = end - 1;
  }
  return keys.map(k => {
    const leg = cache.get(k);
    leg.track ??= decodePolyline(leg.shape);
    return leg;
  });
}

async function fetchLegs(points, avoidHighways, avoidTolls) {
  let res;
  try {
    res = await fetch(ROUTE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        locations: points.map(p => ({ lat: p.lat, lon: p.lon })),
        costing: 'motorcycle',
        costing_options: { motorcycle: { use_highways: avoidHighways ? 0 : 1, use_tolls: avoidTolls ? 0 : 0.5 } },
        directions_type: 'none',
        units: 'kilometers',
      }),
    });
  } catch {
    throw new Error('Ingen kontakt med rutt-tjänsten.');
  }
  if (res.status === 429) throw new Error('Rutt-tjänsten är upptagen. Vänta en stund.');
  if (res.status === 400) throw new Error('Ingen väg hittades mellan punkterna.');
  if (!res.ok) throw new Error('Rutt-tjänsten svarar inte just nu.');
  const { trip } = await res.json();
  return trip.legs.map(l => ({ shape: l.shape, distance: l.summary.length * 1000, time: l.summary.time }));
}

export async function searchPlaces(query, center, signal) {
  const q = new URLSearchParams({ q: query, limit: 10, lat: center.lat.toFixed(2), lon: center.lng.toFixed(2) });
  const res = await fetch(`${SEARCH_URL}?${q}`, { signal });
  if (!res.ok) throw new Error();
  return (await res.json()).features.map(({ properties: p, geometry }) => {
    const street = [p.street, p.housenumber].filter(Boolean).join(' ');
    const name = p.name || street || p.city || query;
    const detail = [...new Set([street, p.city, p.county, p.country])].filter(x => x && x !== name).join(', ');
    return { name, detail, lat: geometry.coordinates[1], lon: geometry.coordinates[0] };
  });
}
