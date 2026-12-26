// Ren logik utan webbläsarberoenden: geometri, GPX, kartlänkar och inspelningsregler.
// Porterad från MCRutt (RideToRoute, GPXExporter, MapsLauncher, RideRecorder).

export function distance(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Avkodar Valhallas vägform (polyline med sex decimaler) till [lat, lon] */
export function decodePolyline(str) {
  const out = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let shift = 0, result = 0, byte;
    do {
      byte = str.charCodeAt(i++) - 63;
      result |= (byte & 31) << shift;
      shift += 5;
    } while (byte >= 32);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lon += next();
    out.push([lat / 1e6, lon / 1e6]);
  }
  return out;
}

// ---------- Text ----------

const num = (v, digits) => v.toLocaleString('sv-SE', { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const km = (m, digits = 1) => `${num(m / 1000, digits)} km`;
export const kmh = ms => `${Math.round(ms * 3.6)} km/h`;
export function durationText(seconds) {
  const min = Math.round(seconds / 60), h = Math.floor(min / 60);
  if (!h) return `${min} min`;
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}
export function clockText(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .map((n, i) => i ? String(n).padStart(2, '0') : n).join(':');
}

// ---------- Inspelning ----------
// En punkt lagras kompakt som [lat, lon, höjd, fart m/s, tid ms]

export function newRide(now) {
  const when = new Date(now).toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return { id: crypto.randomUUID(), name: `Tur ${when}`, start: now, end: now, points: [], places: [], distance: 0, movingTime: 0, maxSpeed: 0 };
}

export const averageSpeed = ride => ride.movingTime > 0 ? ride.distance / ride.movingTime : 0;
export const rideDuration = ride => (ride.end - ride.start) / 1000;

/** Lägger till en GPS-position i turen. Returnerar farten, eller null om punkten kastades. */
export function recordFix(ride, { latitude, longitude, altitude, speed, accuracy }, time, now) {
  if (!(accuracy >= 0 && accuracy <= 30) || Math.abs(now - time) >= 15000) return null;
  let v = Math.max(0, speed ?? 0);
  const last = ride.points.at(-1);
  if (last) {
    const d = distance(last, [latitude, longitude]);
    const dt = (time - last[4]) / 1000;
    if (d < 5 || dt <= 0) return null;                  // står still – spara inte brus
    if (speed == null || speed < 0) v = d / dt;
    if (v >= 90 || d / dt >= 90) return null;           // över 320 km/h = GPS-hopp
    ride.distance += d;
    // Efter ett uppehåll i GPS:en räknas hela tiden, annars blir snittet för högt
    if ((dt > 30 ? d / dt : v) > 1.5) ride.movingTime += dt;
  }
  ride.maxSpeed = Math.max(ride.maxSpeed, v);
  ride.points.push([latitude, longitude, altitude ?? null, v, time]);
  ride.end = time;
  return v;
}

// ---------- Kartlänkar ----------

export const GOOGLE_MAX = 9;
export const googleSkipped = points => Math.max(0, points.length - 2 - GOOGLE_MAX);
const latLon = p => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;

export function googleMapsURL(points) {
  let middle = points.slice(1, -1);
  if (middle.length > GOOGLE_MAX) {
    const all = middle;
    middle = Array.from({ length: GOOGLE_MAX }, (_, i) => all[Math.floor((i + 0.5) * all.length / GOOGLE_MAX)]);
  }
  const q = new URLSearchParams({ api: 1, origin: latLon(points[0]), destination: latLon(points.at(-1)), travelmode: 'driving' });
  if (middle.length) q.set('waypoints', middle.map(latLon).join('|'));
  return `https://www.google.com/maps/dir/?${q}`;
}

/** Apples länkformat med mellanpunkter, kräver iOS 18.4 */
export function appleMapsURL(points, avoidHighways, avoidTolls) {
  const q = new URLSearchParams({ source: latLon(points[0]), destination: latLon(points.at(-1)) });
  for (const p of points.slice(1, -1)) q.append('waypoint', latLon(p));
  q.set('mode', 'driving');
  const avoid = [avoidTolls && 'tolls', avoidHighways && 'highways'].filter(Boolean);
  if (avoid.length) q.set('avoid', avoid.join(','));
  return `https://maps.apple.com/directions?${q}`;
}

// ---------- GPX ----------

const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const attrs = (lat, lon) => `lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"`;
const gpx = (name, time, body) => `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Ostkakan" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(name)}</name><time>${new Date(time).toISOString()}</time></metadata>
${body}
</gpx>
`;

export function routeGPX(name, points, track, now = Date.now()) {
  return gpx(name, now, `  <rte>
    <name>${esc(name)}</name>
${points.map((p, i) => `    <rtept ${attrs(p.lat, p.lon)}><name>${esc(p.name || `Punkt ${i + 1}`)}</name></rtept>`).join('\n')}
  </rte>
  <trk>
    <name>${esc(name)}</name>
    <trkseg>
${track.map(c => `      <trkpt ${attrs(c[0], c[1])}/>`).join('\n')}
    </trkseg>
  </trk>`);
}

export function rideGPX(ride) {
  // <wpt> måste komma före <trk> enligt GPX-schemat
  const places = ride.places.map(p => `  <wpt ${attrs(p.lat, p.lon)}><time>${new Date(p.time).toISOString()}</time><name>${esc(p.name)}</name></wpt>\n`).join('');
  return gpx(ride.name, ride.start, `${places}  <trk>
    <name>${esc(ride.name)}</name>
    <trkseg>
${ride.points.map(p => `      <trkpt ${attrs(p[0], p[1])}>${p[2] == null ? '' : `<ele>${p[2].toFixed(1)}</ele>`}<time>${new Date(p[4]).toISOString()}</time></trkpt>`).join('\n')}
    </trkseg>
  </trk>`);
}

// ---------- Inspelat spår → planerad tur ----------
// Punkterna väljs där vägen svänger (Douglas–Peucker), så att rutten
// följer samma väg som du körde i stället för att ta en genare.

const MAX_AUTO_POINTS = 25, MAX_GAP = 25000, PLACE_MERGE = 400, MIN_TOLERANCE = 50;

export function rideToPoints(ride) {
  const track = ride.points;
  if (track.length < 2) return [];
  const kx = 111320 * Math.cos(track[0][0] * Math.PI / 180);
  const project = (lat, lon) => [(lon - track[0][1]) * kx, (lat - track[0][0]) * 110540];
  const xy = track.map(p => project(p[0], p[1]));
  const last = xy.length - 1;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  const along = [0];
  for (let i = 1; i <= last; i++) along.push(along[i - 1] + dist(xy[i - 1], xy[i]));
  const total = along[last];

  let indices = simplified(xy, Math.min(MAX_AUTO_POINTS, Math.floor(total / 8000) + 2));
  // Rundtur: minst två punkter ute på slingan, annars blir det samma väg fram och tillbaka
  const isLoop = dist(xy[0], xy[last]) < 1000 && total > 2000;
  indices = fillGaps(indices, along, isLoop ? Math.min(MAX_GAP, total / 3.5) : MAX_GAP);

  const named = new Map();
  for (const place of ride.places) {
    const p = project(place.lat, place.lon);
    let i = 0;
    for (let j = 1; j <= last; j++) if (dist(xy[j], p) < dist(xy[i], p)) i = j;
    if (along[i] < PLACE_MERGE / 2) named.set(0, place.name);
    else if (total - along[i] < PLACE_MERGE / 2) named.set(last, place.name);
    else {
      indices = indices.filter(j => j === 0 || j === last || named.has(j) || Math.abs(along[j] - along[i]) >= PLACE_MERGE);
      indices.push(i);
      named.set(i, place.name);
    }
  }
  return [...new Set(indices)].sort((a, b) => a - b)
    .map(i => ({ lat: track[i][0], lon: track[i][1], name: named.get(i) ?? null }));
}

function simplified(xy, maxCount) {
  let low = MIN_TOLERANCE, high = 50000;
  const fine = douglasPeucker(xy, low);
  if (fine.length <= maxCount) return fine;
  let best = douglasPeucker(xy, high);
  for (let n = 0; n < 25; n++) {
    const mid = Math.sqrt(low * high), result = douglasPeucker(xy, mid);
    if (result.length <= maxCount) { best = result; high = mid; } else low = mid;
  }
  return best;
}

function douglasPeucker(xy, tolerance) {
  const keep = new Set([0, xy.length - 1]);
  const stack = [[0, xy.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = 0, maxI = a;
    for (let i = a + 1; i < b; i++) {
      const d = segmentDistance(xy[i], xy[a], xy[b]);
      if (d > maxD) { maxD = d; maxI = i; }
    }
    if (maxD > tolerance) { keep.add(maxI); stack.push([a, maxI], [maxI, b]); }
  }
  return [...keep].sort((a, b) => a - b);
}

function fillGaps(indices, along, maxGap) {
  const result = [indices[0]];
  for (let n = 1; n < indices.length; n++) {
    const a = indices[n - 1], b = indices[n], gap = along[b] - along[a];
    const parts = Math.ceil(gap / maxGap);
    for (let k = 1; k < parts; k++) {
      let i = a;
      while (along[i] < along[a] + gap * k / parts) i++;
      result.push(i);
    }
    result.push(b);
  }
  return result;
}

function segmentDistance(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

// ---------- Delningslänk ----------
// Hela turen ligger efter # i länken. Den delen skickas aldrig till webbservern.

const TOUR_LINK = /#tur=([A-Za-z0-9_-]+)/;

export function tourLink(base, { name, points, avoidHighways, avoidTolls }) {
  const round = v => Math.round(v * 1e5) / 1e5;           // ungefär en meter
  const data = { v: 1, n: name, u: [+avoidHighways, +avoidTolls], p: points.map(p => [round(p.lat), round(p.lon), ...(p.name ? [p.name] : [])]) };
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const text = btoa(Array.from(bytes, b => String.fromCharCode(b)).join(''));
  return `${base}#tur=${text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** Läser en tur ur en länk, eller ur ett helt meddelande med länken i. Null om det inte finns någon giltig tur. */
export function readTourLink(text) {
  try {
    const code = TOUR_LINK.exec(text)[1].replace(/-/g, '+').replace(/_/g, '/');
    const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(code), c => c.charCodeAt(0))));
    const label = s => typeof s === 'string' && s.trim() ? s.trim().slice(0, 80) : null;
    const valid = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 85 && Math.abs(p[1]) <= 180;
    if (data.v !== 1 || !Array.isArray(data.p) || !data.p.length || data.p.length > 200 || !data.p.every(valid)) return null;
    return {
      name: label(data.n) ?? 'Delad tur',
      points: data.p.map(p => ({ lat: p[0], lon: p[1], name: label(p[2]) })),
      avoidHighways: !!data.u?.[0], avoidTolls: !!data.u?.[1],
    };
  } catch {
    return null;
  }
}

/** Punkterna utan start, och utan mål om turen slutar där den började */
export function withoutStart(points) {
  const loop = points.length > 2 && distance([points[0].lat, points[0].lon], [points.at(-1).lat, points.at(-1).lon]) < 500;
  return { points: points.slice(1, loop ? -1 : undefined), loop };
}
