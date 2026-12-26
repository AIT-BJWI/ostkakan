import * as g from './geo.js';
import * as db from './store.js';
import { calculateLegs, searchPlaces, seedLegs } from './services.js';
import { h, icon, action, stat, sheet, ask, toast } from './ui.js';

const $ = id => document.getElementById(id);
const DEFAULT_NAME = 'MC-tur';
const VERSION = '5';                   // höj även CACHE i sw.js, så hämtar telefonen den nya versionen

const S = {
  id: crypto.randomUUID(), name: DEFAULT_NAME, points: [], legs: [],
  avoidHighways: true, avoidTolls: true, busy: false, error: null,
  selected: null, cleared: null, dragging: false,
  routes: [], rides: [],
  viewing: null,                       // sparad inspelning som visas
  ride: null, speed: 0,                // inspelning som pågår
  me: null, follow: false,
  locating: null,                      // målet som väntar på att din position blir startpunkt
};
let generation = 0;

const saveFailed = () => toast('Kunde inte spara på telefonen');
const persist = (store, value) => db.put(store, value).catch(saveFailed);
const pointName = (p, i) => p.name || `Punkt ${i + 1}`;
const totalDistance = () => S.legs.reduce((s, l) => s + l.distance, 0);
const totalTime = () => S.legs.reduce((s, l) => s + l.time, 0);
const track = () => S.legs.flatMap(l => l.track);
const shortDate = t => new Date(t).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short', year: 'numeric' });

// ---------- Karta ----------

const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([57.36, 14.1], 8);
map.attributionControl.setPrefix(false);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> · Rutt: Valhalla/FOSSGIS · Sök: Photon',
}).addTo(map);
L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);

const plannedLayer = L.layerGroup().addTo(map);
const rideLayer = L.layerGroup().addTo(map);
const line = (coords, color, extra) => L.polyline(coords, { color, weight: 6, opacity: .9, interactive: false, ...extra });
let recLine = null, meMarker = null;

function pin(content, cls) {
  const el = h('div');
  el.append(h('b', null, content));
  // 44 px träffyta runt en mindre markör
  return L.divIcon({ html: el, className: `pin ${cls}`, iconSize: [44, 44] });
}

function drawPlanned() {
  if (S.dragging) return;              // byt inte ut markören under fingret
  plannedLayer.clearLayers();
  if (S.viewing) return;
  if (S.legs.length) {
    for (const leg of S.legs) line(leg.track, '#3f4a9c').addTo(plannedLayer);
  } else if (S.points.length > 1) {
    line(S.points.map(p => [p.lat, p.lon]), '#3f4a9c', { weight: 3, dashArray: '4 9' }).addTo(plannedLayer);
  }
  S.points.forEach((p, i) => {
    const cls = p.id === S.selected ? 'selected' : i === 0 ? 'start' : i === S.points.length - 1 ? 'end' : '';
    const m = L.marker([p.lat, p.lon], { icon: pin(String(i + 1), cls), draggable: !S.ride, title: pointName(p, i), zIndexOffset: i })
      .addTo(plannedLayer);
    m.on('click', () => {
      if (S.ride) return;
      S.selected = S.selected === p.id ? null : p.id;
      render();
    });
    m.on('dragstart', () => { S.dragging = true; });
    m.on('dragend', () => {
      S.dragging = false;
      const { lat, lng } = m.getLatLng();
      S.selected = p.id;
      // Namnet (t.ex. från sökning) stämmer inte längre när punkten flyttats
      changePoints(S.points.map(q => q.id === p.id ? { ...q, lat, lon: lng, name: null } : q));
    });
  });
}

function drawRide() {
  rideLayer.clearLayers();
  recLine = null;
  const ride = S.ride ?? S.viewing;
  if (!ride) return;
  const coords = ride.points.map(p => [p[0], p[1]]);
  if (S.ride) recLine = line(coords, '#d92b38').addTo(rideLayer);
  else {
    line(coords, '#d96b00').addTo(rideLayer);
    L.marker(coords[0], { icon: pin(icon('flag'), 'start'), title: 'Start', interactive: false }).addTo(rideLayer);
    L.marker(coords.at(-1), { icon: pin(icon('flag'), 'end'), title: 'Mål', interactive: false }).addTo(rideLayer);
  }
  for (const p of ride.places) {
    L.marker([p.lat, p.lon], { icon: pin(icon('star'), 'star'), title: p.name })
      .bindTooltip(document.createTextNode(p.name).textContent.replace(/[&<>]/g, ''), { direction: 'top', offset: [0, -12] })
      .addTo(rideLayer);
  }
}

function zoomTo(coords) {
  if (!coords.length) return;
  setFollow(false);
  map.fitBounds(L.latLngBounds(coords), {
    paddingTopLeft: [40, 50], paddingBottomRight: [40, $('panel').offsetHeight + 50], maxZoom: 14,
  });
}
const zoomToRoute = () => zoomTo(S.legs.length ? track() : S.points.map(p => [p.lat, p.lon]));

// Ett tryck lägger till en punkt, ett dubbeltryck zoomar bara
let tapTimer = null;
map.on('click', e => {
  if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; return; }
  tapTimer = setTimeout(() => {
    tapTimer = null;
    if (S.selected) { S.selected = null; render(); }
    else if (!S.ride && !S.viewing) addDestination(e.latlng.lat, e.latlng.wrap().lng);
  }, 260);
});
map.on('dragstart', () => setFollow(false));

// ---------- Position ----------

let watchId = null, denied = false;
const locationWaiters = new Set();

function startLocation() {
  if (watchId != null) return;
  if (!navigator.geolocation) return locationError({ code: 2 });
  watchId = navigator.geolocation.watchPosition(onPosition, locationError,
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}
function stopLocation() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

function onPosition({ coords, timestamp }) {
  S.me = { lat: coords.latitude, lon: coords.longitude, accuracy: coords.accuracy, time: Date.now() };
  denied = false;
  const at = [S.me.lat, S.me.lon];
  if (!meMarker) {
    meMarker = L.marker(at, { icon: L.divIcon({ html: '<b></b>', className: 'pin me', iconSize: [24, 24] }), interactive: false, zIndexOffset: 1000 }).addTo(map);
  } else meMarker.setLatLng(at);
  if (S.ride) recordPosition(coords, timestamp);
  if (S.follow) map.setView(at, Math.max(map.getZoom(), S.ride ? 15 : 13));
  // Första positionen kan vara en grov gissning, vänta en stund på en bättre
  locationWaiters.forEach(done => {
    if (coords.accuracy <= 100) done(S.me);
    else done.timer ??= setTimeout(() => done(S.me), 6000);
  });
}

function locationError(err) {
  if (err.code === 1) {
    denied = true;
    stopLocation();
    setFollow(false);
    toast('Ostkakan får inte använda din plats. Tillåt det i Inställningar → Integritet och säkerhet → Platstjänster.');
    if (S.ride) finishRecording();
  } else if (S.ride || S.follow) {
    toast('Hittar ingen GPS-signal än');
  }
  // Bara ett nej är slutgiltigt. "Ingen signal än" är vanligt precis i början, så då väntar vi vidare
  if (err.code === 1 || watchId == null) locationWaiters.forEach(done => done(null));
}

/** Aktuell position, eller null om den inte går att få */
function whereAmI() {
  if (S.me && S.me.accuracy <= 100 && Date.now() - S.me.time < 30000) return Promise.resolve(S.me);
  return new Promise(resolve => {
    const done = me => {
      clearTimeout(done.timer);
      clearTimeout(limit);
      locationWaiters.delete(done);
      if (!S.ride && !S.follow && !locationWaiters.size) stopLocation();
      resolve(me);
    };
    const limit = setTimeout(() => done(null), 60000);
    locationWaiters.add(done);
    startLocation();
  });
}

function setFollow(on) {
  S.follow = on;
  $('locate').setAttribute('aria-pressed', on);
}
$('locate').append(icon('locate'));
$('locate').onclick = () => {
  setFollow(!S.follow);
  if (!S.follow) return;
  startLocation();
  if (S.me) map.setView([S.me.lat, S.me.lon], Math.max(map.getZoom(), 13));
};

// ---------- Planering ----------

async function changePoints(points) {
  S.points = points;
  if (points.length) S.cleared = null;
  if (!points.some(p => p.id === S.selected)) S.selected = null;
  await recalculate();
}
const addPoint = (lat, lon, name = null) => changePoints([...S.points, { id: crypto.randomUUID(), lat, lon, name }]);

/** Första punkten i en tom tur blir målet, och rutten börjar där du är */
async function addDestination(lat, lon, name = null) {
  const empty = !S.points.length;
  const adding = addPoint(lat, lon, name);
  if (!empty || denied) return adding;
  const goal = S.points[0].id;
  S.locating = goal;
  render();
  const me = await whereAmI();
  if (S.locating !== goal) return;     // ett nyare mål har tagit över
  S.locating = null;
  const waiting = S.points.some(p => p.id === goal) && !S.ride && !S.viewing;
  if (!me && waiting && !denied) toast('Hittade inte din position. Tryck på kartan för nästa punkt.');
  if (!me || !waiting || g.distance([me.lat, me.lon], [lat, lon]) < 50) return render();
  const done = changePoints([{ id: crypto.randomUUID(), lat: me.lat, lon: me.lon, name: 'Start' }, ...S.points]);
  zoomToRoute();
  await done;
}

async function recalculate() {
  const mine = ++generation;
  S.error = null;
  S.legs = [];
  S.busy = S.points.length > 1;
  render();
  if (!S.busy) return;
  try {
    const legs = await calculateLegs(S.points, S.avoidHighways, S.avoidTolls, () => mine === generation);
    if (mine !== generation) return;
    S.legs = legs;
  } catch (e) {
    if (mine !== generation) return;
    S.error = e.message;
  }
  S.busy = false;
  saveRoute();
  render();
}

function snapshot() {
  return {
    id: S.id, name: S.name, points: S.points.map(({ lat, lon, name }) => ({ lat, lon, name })),
    avoidHighways: S.avoidHighways, avoidTolls: S.avoidTolls,
    distance: totalDistance(), duration: totalTime(),
    legs: S.legs.map(({ key, shape, distance, time }) => ({ key, shape, distance, time })),
    updated: Date.now(),
  };
}

/** Sparar turen automatiskt när den har minst två punkter */
function saveRoute() {
  if (S.points.length < 2) return;
  const route = snapshot();
  const old = S.routes.find(r => r.id === route.id);
  const content = r => JSON.stringify([r.name, r.points, r.avoidHighways, r.avoidTolls, r.distance]);
  if (old && content(old) === content(route)) return;
  S.routes = [route, ...S.routes.filter(r => r.id !== route.id)];
  persist('routes', route);
}

async function openRoute(route) {
  seedLegs(route.legs);
  Object.assign(S, {
    id: route.id, name: route.name, avoidHighways: route.avoidHighways, avoidTolls: route.avoidTolls,
    selected: null, cleared: null, viewing: null,
  });
  drawRide();
  const done = changePoints(route.points.map(p => ({ ...p, id: crypto.randomUUID() })));
  zoomToRoute();
  const mine = generation;
  await done;
  if (mine === generation) zoomToRoute();
}

async function newRoute() {
  if (S.points.length === 1 && !await ask({
    title: 'Börja på en ny tur?', text: 'Punkten du satt ut försvinner. En tur sparas först när den har minst två punkter.', ok: 'Ny tur', danger: true,
  })) return;
  Object.assign(S, { id: crypto.randomUUID(), name: DEFAULT_NAME, viewing: null, cleared: null });
  drawRide();
  changePoints([]);
}

function undo() {
  if (!S.points.length && S.cleared) openRoute(S.cleared);
  else changePoints(S.points.slice(0, -1));
}

async function clearPoints() {
  if (!await ask({ title: 'Ta bort alla punkter?', text: 'Du kan ta tillbaka dem med Ångra.', ok: 'Ta bort alla', danger: true })) return;
  const before = snapshot();
  changePoints([]);
  S.cleared = before;
  render();
}

async function rename() {
  const target = S.viewing ?? S;
  const name = await ask({ title: 'Byt namn på turen', input: target.name, ok: 'Spara' });
  if (!name) return;
  target.name = name;
  if (S.viewing) persist('rides', S.viewing); else saveRoute();
  render();
}

function openURL(url) {
  const a = h('a', { href: url, target: '_blank', rel: 'noopener' });
  document.body.append(a);
  a.click();
  a.remove();
}

async function openGoogle() {
  const skipped = g.googleSkipped(S.points);
  if (skipped && !await ask({
    title: 'För många punkter för Google Maps',
    text: `Google Maps tar högst ${g.GOOGLE_MAX} mellanpunkter. ${skipped} punkter hoppas över, och vägen kan därför bli en annan.`,
    ok: 'Öppna ändå',
  })) return;
  openURL(g.googleMapsURL(S.points));
}

async function shareGPX(name, content) {
  const file = new File([content], `${name.replace(/[\\/:*?"<>|]/g, '.').replace(/\s+/g, '_')}.gpx`, { type: 'application/gpx+xml' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(file);
  const a = h('a', { href: url, download: file.name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------- Dela med länk ----------

const appURL = location.origin + location.pathname;

async function sendLink(points) {
  const url = g.tourLink(appURL, { ...S, points });
  if (navigator.share) {
    try { await navigator.share({ title: S.name, url }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  copy(url);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Länken är kopierad'); }
  catch { ask({ title: 'Kopiera länken', input: text, ok: 'Klar', cancel: 'Stäng' }); }
}

/** Små val i ett ark. Knapparna kör direkt i trycket, annars nekar Safari delning och kopiering */
function choose(title, text, options, right = 'Avbryt') {
  sheet({
    title, right,
    render: (body, dialog) => body.replaceChildren(h('p.muted', { style: 'margin:4px 4px 14px' }, text),
      h('div.card', null, options.map(([name, label, run]) =>
        h('button.item', { onclick: () => { dialog.close(); run(); } }, icon(name), label)))),
  });
}

function shareTour() {
  const { points, loop } = g.withoutStart(S.points);
  choose('Dela tur', 'Alla som får länken ser turens punkter. Börjar turen hemma hos dig kan du utelämna starten.', [
    ['share', 'Dela hela turen', () => sendLink(S.points)],
    ...(points.length ? [['share', loop ? 'Dela utan start och mål' : 'Dela utan startpunkt', () => sendLink(points)]] : []),
  ]);
}

/** Öppnar en delad tur som en egen kopia */
function openShared(tour) {
  const same = r => r.name === tour.name && JSON.stringify(r.points) === JSON.stringify(tour.points);
  const existing = S.routes.find(same);
  if (existing) return openRoute(existing);
  if (tour.points.length > 1) return openRoute({ ...tour, id: crypto.randomUUID() });
  // Bara ett mål: rutten räknas från mottagarens egen position
  const [goal] = tour.points;
  Object.assign(S, { ...tour, id: crypto.randomUUID(), points: [], legs: [], selected: null, cleared: null, viewing: null });
  drawRide();
  map.setView([goal.lat, goal.lon], 11);
  return addDestination(goal.lat, goal.lon, goal.name);
}

/** Tar hand om en delningslänk som appen öppnades med */
function openFromAddress() {
  if (!location.hash.startsWith('#tur=')) return false;
  const link = location.href, tour = g.readTourLink(link);
  if (S.ride) { toast('Avsluta inspelningen innan du öppnar en delad tur'); return false; }
  history.replaceState(null, '', appURL);        // annars öppnas turen igen vid omladdning
  if (!tour) { toast('Länken är trasig. Be om en ny.'); return false; }
  openShared(tour);
  if (navigator.standalone === false) {
    // iOS öppnar länkar i Safari, som inte delar turer med appen på hemskärmen
    choose(tour.name, 'Turen är öppnad i Safari. Har du Ostkakan på hemskärmen? Kopiera länken, öppna appen och välj Mina turer → Klistra in länk.', [
      ['share', 'Kopiera länken till appen', () => copy(link)],
    ], 'Visa turen');
  }
  return true;
}
addEventListener('hashchange', openFromAddress);

async function pasteLink(dialog) {
  let tour = null;
  try { tour = g.readTourLink(await navigator.clipboard.readText()); } catch { /* nekad: klistra in för hand */ }
  if (!tour) {
    const text = await ask({ title: 'Klistra in länk', text: 'Håll fingret på fältet och välj Klistra in.', input: '', ok: 'Öppna turen', maxLength: 20000 });
    if (!text) return;
    tour = g.readTourLink(text);
    if (!tour) return toast('Där fanns ingen tur. Kopiera hela länken och försök igen.');
  }
  dialog.close();
  openShared(tour);
}

// ---------- Inspelning ----------

let updates = null;                    // service workern, som håller koll på nya versioner
let wakeLock = null, clock = null, unsaved = 0, startingLock = false;

async function keepAwake() {
  if (!S.ride || document.visibilityState !== 'visible' || startingLock || (wakeLock && !wakeLock.released)) return;
  startingLock = true;
  try { wakeLock = await navigator.wakeLock.request('screen'); if (!S.ride) wakeLock.release(); }
  catch { toast('Skärmen kan släckas. Stäng av autolås, annars pausas inspelningen.'); }
  startingLock = false;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    denied = false;                    // platsåtkomsten kan ha ändrats i Inställningar
    updates?.update().catch(() => {});
  }
  if (!S.ride) return;
  if (document.visibilityState === 'hidden') { saveRide(); return; }
  // iOS kan ha stoppat positionen medan appen låg i bakgrunden
  stopLocation();
  startLocation();
  keepAwake();
});

const saveRide = () => { unsaved = 0; return persist('rides', S.ride); };

function beginRecording(ride) {
  Object.assign(S, { ride, speed: 0, selected: null, viewing: null });
  ride.active = true;
  unsaved = 0;
  setFollow(true);
  stopLocation();
  startLocation();
  keepAwake();
  clock = setInterval(updateRecording, 1000);
  drawRide();
  render();
}

function recordPosition(coords, time) {
  const v = g.recordFix(S.ride, coords, time, Date.now());
  if (v == null) {
    if (coords.speed != null && coords.speed >= 0) S.speed = coords.speed;
  } else {
    S.speed = v;
    recLine?.addLatLng([coords.latitude, coords.longitude]);
    if (++unsaved >= 20) saveRide();
  }
  updateRecording();
}

function markPlace() {
  if (!S.me || Date.now() - S.me.time > 30000) return toast('Väntar på GPS – försök igen');
  const place = { lat: S.me.lat, lon: S.me.lon, name: `Plats ${S.ride.places.length + 1}`, time: Date.now() };
  S.ride.places.push(place);
  saveRide();                          // platsen ska inte kunna försvinna
  drawRide();
  toast(`${place.name} sparad`);
}

async function askStop() {
  if (await ask({ title: 'Avsluta inspelningen?', ok: 'Avsluta och spara', cancel: 'Fortsätt spela in' }) && S.ride) finishRecording();
}

function finishRecording() {
  const ride = S.ride;
  clearInterval(clock);
  wakeLock?.release();
  wakeLock = null;
  S.ride = null;
  setFollow(false);
  stopLocation();                      // GPS:en drar batteri, starta den bara när den behövs
  keepRide(ride);
}

/** Sparar en färdig inspelning och visar den, eller kastar den om den är för kort */
function keepRide(ride) {
  delete ride.active;
  if (ride.points.length < 2) {
    db.remove('rides', ride.id).catch(saveFailed);
    drawRide();
    render();
    return toast('Turen var för kort för att sparas');
  }
  S.rides = [ride, ...S.rides.filter(r => r.id !== ride.id)].sort((a, b) => b.start - a.start);
  persist('rides', ride);
  showRide(ride);
}

function showRide(ride) {
  S.viewing = ride;
  S.selected = null;
  render();
  drawRide();
  zoomTo(ride.points.map(p => [p[0], p[1]]));
}
function closeRide() {
  S.viewing = null;
  drawRide();
  render();
  zoomToRoute();
}

async function deleteRide(ride) {
  if (!await ask({ title: 'Radera inspelningen?', text: `”${ride.name}” går inte att få tillbaka.`, ok: 'Radera', danger: true })) return false;
  S.rides = S.rides.filter(r => r.id !== ride.id);
  db.remove('rides', ride.id).catch(saveFailed);
  if (S.viewing?.id === ride.id) closeRide();
  return true;
}
async function deleteRoute(route) {
  if (!await ask({ title: 'Radera turen?', text: `”${route.name}” går inte att få tillbaka.`, ok: 'Radera', danger: true })) return false;
  S.routes = S.routes.filter(r => r.id !== route.id);
  db.remove('routes', route.id).catch(saveFailed);
  if (S.id === route.id) {             // annars sparas den igen vid nästa ändring
    Object.assign(S, { id: crypto.randomUUID(), name: DEFAULT_NAME, cleared: null });
    changePoints([]);
  }
  return true;
}

function makeRoute(ride) {
  openRoute({ id: crypto.randomUUID(), name: ride.name, points: g.rideToPoints(ride), avoidHighways: false, avoidTolls: false });
}

// ---------- Toppfält och panel ----------

const tool = (name, label, onclick) => h('button.tool', { onclick, 'aria-label': label }, icon(name));

function render() {
  const title = S.ride ? 'Inspelning' : (S.viewing ?? S).name;
  $('bar').replaceChildren(
    h('div', null, tool('list', 'Mina turer', () => showTours(S.viewing ? 'rides' : 'routes'))),
    h('h1', null, title),
    h('div', null, !S.ride && !S.viewing && tool('search', 'Sök plats', showSearch), !S.ride && tool('more', 'Mer', showMenu)));
  $('panel').replaceChildren(...(S.ride ? recordingPanel() : S.viewing ? ridePanel(S.viewing) : planningPanel()));
  placeCredits();
  drawPlanned();
}

/** Håller skalan och kartans upphovstext ovanför panelen */
function placeCredits() {
  const space = $('map').getBoundingClientRect().bottom - $('panel').getBoundingClientRect().top + 4;
  $('map').style.setProperty('--panel-space', `${space}px`);
}
// iOS ändrar storleken efter start på hemskärmen, inte alltid med en resize-händelse
new ResizeObserver(() => { map.invalidateSize(); placeCredits(); }).observe($('map'));
new ResizeObserver(placeCredits).observe($('panel'));

function planningPanel() {
  const i = S.points.findIndex(p => p.id === S.selected);
  const summary = S.locating && S.points.length ? h('span.row.muted', null, h('span.spin'), 'Hämtar din position')
    : S.busy ? h('span.row.muted', null, h('span.spin'), 'Räknar fram vägen')
    : S.legs.length ? h('span.num', { style: 'white-space:nowrap' }, h('b', null, g.km(totalDistance(), 0)), ` · ${g.durationText(totalTime())}`)
    : S.error ? h('span.danger', null, S.error)
    : h('span.muted', null, S.points.length ? 'Lägg till en punkt till' : 'Tryck på kartan dit du vill åka');
  const avoids = [S.avoidHighways && 'motorväg', S.avoidTolls && 'betalväg'].filter(Boolean);
  return [
    h('div.row', { style: 'min-height:26px' }, h('div.grow', null, summary),
      S.error && !S.busy ? h('button.link', { onclick: recalculate }, 'Försök igen')
        : S.legs.length > 0 && avoids.length > 0 && h('span.small.muted', null, `Ej ${avoids.join('/')}`)),
    i >= 0
      ? h('div.row', null, h('span.grow.clip', null, pointName(S.points[i], i)),
          h('button.btn.danger', { onclick: () => changePoints(S.points.filter(p => p.id !== S.selected)) }, icon('trash'), 'Ta bort'),
          h('button.btn.primary', { onclick: () => { S.selected = null; render(); } }, 'Klar'))
      : h('div.acts', null,
          action('undo', 'Ångra', undo, { disabled: !S.points.length && !S.cleared }),
          action('points', 'Punkter', showPoints),
          action('record', 'Spela in', () => beginRecording(g.newRide(Date.now())), { cls: '.danger' })),
  ];
}

let rec = null;
/** Byggs en gång; därefter byts bara siffrorna, så att knapparna aldrig försvinner under fingret */
function recordingPanel() {
  rec = { clock: h('span.num'), speed: stat('', 'Fart'), distance: stat('', 'Sträcka'), average: stat('', 'Snitt'), hint: h('div.small.muted', { style: 'text-align:center' }) };
  updateRecording();
  return [
    h('div.row', null, h('span.dot'), h('b.grow.danger', null, 'Spelar in'), rec.clock),
    h('div.stats.big', null, rec.speed, rec.distance, rec.average),
    h('div.acts', { style: 'gap:12px' },
      h('button.btn.star', { onclick: markPlace }, icon('star'), 'Spara plats'),
      h('button.btn.red', { onclick: askStop }, icon('stop'), 'Avsluta')),
    rec.hint,
  ];
}
function updateRecording() {
  if (!S.ride || !rec) return;
  rec.clock.textContent = g.clockText((Date.now() - S.ride.start) / 1000);
  // Visa inte en gammal fart om GPS-signalen försvunnit
  const lost = !S.me || Date.now() - S.me.time > 10000;
  rec.speed.firstChild.textContent = lost ? '–' : g.kmh(S.speed);
  rec.hint.textContent = lost ? 'Söker GPS-signal …' : 'Ha appen öppen och skärmen tänd under turen';
  rec.distance.firstChild.textContent = g.km(S.ride.distance);
  rec.average.firstChild.textContent = g.kmh(g.averageSpeed(S.ride));
}

function ridePanel(ride) {
  return [
    h('div.row', null,
      h('div.grow', null, h('b.clip', { style: 'display:block' }, ride.name),
        h('span.small.muted', null, new Date(ride.start).toLocaleString('sv-SE', { dateStyle: 'medium', timeStyle: 'short' }))),
      h('button.icon', { onclick: closeRide, 'aria-label': 'Stäng' }, icon('close'))),
    h('div.stats', null, stat(g.km(ride.distance), 'Sträcka'), stat(g.durationText(g.rideDuration(ride)), 'Tid')),
    h('div.stats', null, stat(g.kmh(g.averageSpeed(ride)), 'Snitt'), stat(g.kmh(ride.maxSpeed), 'Max'),
      ride.places.length > 0 && stat(String(ride.places.length), ride.places.length === 1 ? 'Plats' : 'Platser')),
    h('div.acts', null,
      action('route', 'Gör till tur', () => makeRoute(ride)),
      action('share', 'GPX', () => shareGPX(ride.name, g.rideGPX(ride))),
      action('trash', 'Radera', () => deleteRide(ride), { cls: '.danger' })),
  ];
}

// ---------- Ark: meny ----------

function showMenu() {
  const item = (name, label, run, { disabled = false, cls = '' } = {}) => dialog =>
    h(`button.item${cls}`, { disabled, onclick: () => { dialog.close(); run(); } }, icon(name), label);
  const toggle = (label, key) => dialog =>
    h('button.item', { role: 'switch', 'aria-checked': S[key], onclick: () => { S[key] = !S[key]; dialog.refresh(); recalculate(); } },
      h('span.grow', null, label), h('span.switch'));
  sheet({
    title: 'Mer', right: 'Klar',
    render(body, dialog) {
      const few = S.points.length < 2;
      const card = (...items) => h('div.card', null, items.map(i => i(dialog)));
      body.replaceChildren(...(S.viewing ? [
        card(item('plus', 'Ny tur', newRoute), item('pencil', 'Byt namn', rename),
          item('share', 'Exportera GPX', () => shareGPX(S.viewing.name, g.rideGPX(S.viewing))),
          item('expand', 'Visa hela inspelningen', () => zoomTo(S.viewing.points.map(p => [p[0], p[1]])))),
      ] : [
        card(item('plus', 'Ny tur', newRoute), item('pencil', 'Byt namn', rename),
          item('expand', 'Visa hela turen', zoomToRoute, { disabled: !S.points.length }),
          item('share', 'Dela tur', shareTour, { disabled: S.points.length < 2 }),
          item('share', 'Exportera GPX', () => shareGPX(S.name, g.routeGPX(S.name, S.points, track())), { disabled: !S.legs.length })),
        h('h3', null, 'Öppna turen i'),
        card(item('map', 'Apple Kartor', () => openURL(g.appleMapsURL(S.points, S.avoidHighways, S.avoidTolls)), { disabled: few }),
          item('map', 'Google Maps', openGoogle, { disabled: few })),
        h('h3', null, 'Ruttval'),
        card(toggle('Undvik motorväg', 'avoidHighways'), toggle('Undvik betalvägar', 'avoidTolls')),
        h('div', { style: 'height:16px' }),
        card(item('trash', 'Rensa punkter', clearPoints, { disabled: !S.points.length, cls: '.danger' })),
        h('p.small.muted', { style: 'text-align:center' }, `Ostkakan version ${VERSION}`),
      ]));
    },
  });
}

// ---------- Ark: sök ----------

function showSearch() {
  let timer, controller;
  const results = h('div');
  const hint = (title, text) => h('div.empty', null, h('b', null, title), text);
  const start = () => results.replaceChildren(hint('Sök plats', 'T.ex. en ort, adress eller ett kafé.'));
  const field = h('input', { type: 'search', placeholder: 'Sök ort, adress eller kafé', 'aria-label': 'Sök plats', autocomplete: 'off', enterKeyHint: 'search' });
  const dialog = sheet({
    title: 'Lägg till plats', tall: true,
    render: body => body.replaceChildren(field, h('div', { style: 'height:12px' }), results),
    onclose: () => { clearTimeout(timer); controller?.abort(); },
  });
  async function search() {
    controller?.abort();
    const query = field.value.trim();
    if (query.length < 2) return start();
    const mine = controller = new AbortController();
    try {
      const places = await searchPlaces(query, map.getCenter(), mine.signal);
      if (mine !== controller) return;
      results.replaceChildren(places.length ? h('div.card', null, places.map(p =>
        h('button.item', { onclick: async () => { dialog.close(); const added = addDestination(p.lat, p.lon, p.name); zoomToRoute(); await added; zoomToRoute(); } },
          h('span.grow', null, h('div', null, p.name), h('div.small.muted', null, p.detail)), icon('plus'))))
        : hint('Inga träffar', 'Prova ett annat namn eller lägg till orten.'));
    } catch {
      if (mine === controller && !mine.signal.aborted) results.replaceChildren(hint('Sökningen svarar inte', 'Kontrollera uppkopplingen och försök igen.'));
    }
  }
  field.oninput = () => { clearTimeout(timer); timer = setTimeout(search, 350); };
  start();
  field.focus({ preventScroll: true });
}

// ---------- Ark: punkter ----------

function showPoints() {
  sheet({
    title: 'Punkter', right: 'Klar',
    left: dialog => [h('button.link', {
      disabled: S.points.length < 2,
      onclick: () => update(dialog, [...S.points].reverse()),
    }, 'Vänd rutten')],
    render(body, dialog) {
      const complete = S.legs.length === S.points.length - 1;
      const card = h('div.card', null, S.points.map((p, i) => {
        const cls = i === 0 ? '.start' : i === S.points.length - 1 ? '.end' : '';
        const row = h('div.item', null, h(`span.marker${cls}`, null, String(i + 1)),
          h('div.grow', null, h('div.clip', null, pointName(p, i)),
            complete && S.legs[i] && h('div.small.muted.num', null, `↓ ${g.km(S.legs[i].distance)} · ${g.durationText(S.legs[i].time)}`)),
          h('button.icon', { 'aria-label': `Ta bort ${pointName(p, i)}`, onclick: () => update(dialog, S.points.filter(q => q !== p)) }, icon('trash')));
        const grip = h('button.icon.grip', { 'aria-label': `Flytta ${pointName(p, i)}. Använd piltangenterna.` }, icon('grip'));
        grip.onpointerdown = e => dragRow(e, row, i, dialog);
        grip.onkeydown = e => {
          const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
          if (step) { e.preventDefault(); movePoint(dialog, i, i + step); }
        };
        row.append(grip);
        return row;
      }));
      body.replaceChildren(...(S.points.length ? [card] : []),
        h('h3', null, 'Lägg till punkt'),
        h('div.card', null,
          h('button.item', { onclick: () => { dialog.close(); showSearch(); } }, icon('search'), 'Sök plats'),
          h('button.item', { onclick: async e => {
            e.currentTarget.disabled = true;
            const me = await whereAmI();
            if (me) await update(dialog, [...S.points, { id: crypto.randomUUID(), lat: me.lat, lon: me.lon, name: 'Min position' }]);
            else if (dialog.open) dialog.refresh();
          } }, icon('locate'), 'Min position')),
        h('p.small.muted', { style: 'margin:10px 4px' }, 'Nya punkter hamnar sist. Dra i handtaget för att flytta dem. Du kan också trycka på kartan. Är turen tom börjar den där du är.'));
    },
    onclose: () => { if (S.points.length) zoomToRoute(); },
  });
}

async function update(dialog, points) {
  const done = changePoints(points);
  dialog.refresh();
  await done;
  if (dialog.open) dialog.refresh();
}
function movePoint(dialog, from, to) {
  if (to < 0 || to >= S.points.length || to === from) return;
  const points = [...S.points];
  points.splice(to, 0, ...points.splice(from, 1));
  update(dialog, points);
}

function dragRow(e, row, from, dialog) {
  e.preventDefault();
  const grip = e.currentTarget, rows = [...row.parentElement.children];
  const boxes = rows.map(r => r.getBoundingClientRect());
  const startY = e.clientY;
  let to = from;
  grip.setPointerCapture(e.pointerId);
  row.classList.add('lifted');
  grip.onpointermove = ev => {
    const dy = ev.clientY - startY;
    row.style.transform = `translateY(${dy}px)`;
    const middle = boxes[from].top + boxes[from].height / 2 + dy;
    to = boxes.filter((b, i) => i !== from && b.top + b.height / 2 < middle).length;
    rows.forEach((r, i) => {
      if (i === from) return;
      const shift = i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0;
      r.style.transform = shift ? `translateY(${shift * boxes[from].height}px)` : '';
    });
  };
  const end = commit => () => {
    grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
    rows.forEach(r => { r.style.transform = ''; });
    row.classList.remove('lifted');
    if (commit) movePoint(dialog, from, to);
  };
  grip.onpointerup = end(true);
  grip.onpointercancel = end(false);
}

// ---------- Ark: mina turer ----------

function showTours(tab) {
  let period = 'year';
  const segment = (options, value, pick) => h('div.seg', null, options.map(([id, label]) =>
    h('button', { 'aria-pressed': id === value, onclick: () => pick(id) }, label)));
  const empty = (title, text) => h('div.empty', null, h('b', null, title), text);

  sheet({
    title: 'Mina turer', tall: true,
    left: dialog => tab === 'routes' && !S.ride ? [h('button.link', { onclick: () => { dialog.close(); newRoute(); } }, 'Ny tur')] : [],
    render(body, dialog) {
      dialog.querySelector(':scope > .seg')?.remove();
      body.before(segment([['routes', 'Planerade'], ['rides', 'Inspelade'], ['stats', 'Statistik']], tab, id => { tab = id; dialog.refresh(); body.scrollTop = 0; }));
      const row = (item, detail, current, open, del) => h('div.item', null,
        h('button.grow.open', { disabled: !!S.ride, onclick: () => { dialog.close(); open(item); } },
          h('b.clip', { style: 'display:block' }, item.name), h('span.small.muted.num', null, detail)),
        current && icon('check'),
        h('button.icon', { 'aria-label': `Radera ${item.name}`, onclick: async () => { if (await del(item)) dialog.refresh(); } }, icon('trash')));
      const note = S.ride && h('p.small.muted', null, 'Avsluta inspelningen för att öppna en annan tur.');

      if (tab === 'routes') {
        const paste = h('div.card', { style: 'margin-bottom:14px' },
          h('button.item', { disabled: !!S.ride, onclick: () => pasteLink(dialog) }, icon('plus'), 'Klistra in länk till en delad tur'));
        body.replaceChildren(...[note, paste, S.routes.length ? h('div.card', null, S.routes.map(r => row(r,
          `${r.distance ? `${g.km(r.distance, 0)} · ${g.durationText(r.duration)} · ` : ''}${r.points.length} punkter · ${shortDate(r.updated)}`,
          !S.viewing && r.id === S.id, openRoute, deleteRoute)))
          : empty('Inga planerade turer', 'Turer sparas automatiskt när de har minst två punkter.')].filter(Boolean));
      } else if (tab === 'rides') {
        body.replaceChildren(...[note, S.rides.length ? h('div.card', null, S.rides.map(r => row(r,
          `${g.km(r.distance)} · ${g.durationText(g.rideDuration(r))} · snitt ${g.kmh(g.averageSpeed(r))}`,
          S.viewing?.id === r.id, showRide, deleteRide)))
          : empty('Inga inspelade turer', 'Tryck på Spela in innan du kör, så sparas vägen du faktiskt tar.')].filter(Boolean));
      } else if (!S.rides.length) {
        body.replaceChildren(empty('Ingen statistik än', 'Spela in dina turer, så samlas sträcka, tid och rekord här.'));
      } else {
        const periods = segment([['year', 'I år'], ['all', 'Totalt']], period, id => { period = id; dialog.refresh(); });
        periods.style.margin = '0';
        body.replaceChildren(periods, ...statistics(period, ride => { dialog.close(); showRide(ride); }));
      }
    },
  });
}

function statistics(period, open) {
  const year = new Date().getFullYear();
  const rides = period === 'all' ? S.rides : S.rides.filter(r => new Date(r.start).getFullYear() === year);
  const sum = f => rides.reduce((s, r) => s + f(r), 0);
  const out = [];
  if (!rides.length) out.push(h('p.muted', null, 'Inga inspelade turer i år.'));
  else {
    const places = sum(r => r.places.length);
    out.push(h('h3', null, 'Totalt'), h('div.card.tiles', null,
      stat(String(rides.length), rides.length === 1 ? 'Tur' : 'Turer'), stat(g.km(sum(r => r.distance), 0), 'Sträcka'),
      stat(g.durationText(sum(g.rideDuration)), 'Tid i sadeln'), stat(String(places), places === 1 ? 'Sparad plats' : 'Sparade platser')));
    const record = (name, title, f, format) => {
      const best = rides.reduce((a, b) => f(b) > f(a) ? b : a);
      return h('button.item', { disabled: !!S.ride, onclick: () => open(best) }, icon(name),
        h('span.grow', null, h('div', null, title), h('div.small.muted.clip', null, best.name)),
        h('b.num', null, format(f(best))), icon('right'));
    };
    out.push(h('h3', null, 'Rekord'), h('div.card', null,
      record('route', 'Längsta turen', r => r.distance, g.km),
      record('clock', 'Längsta tiden', g.rideDuration, g.durationText),
      record('speed', 'Högsta farten', r => r.maxSpeed, g.kmh),
      record('speed', 'Högsta snittet', g.averageSpeed, g.kmh)));
    const pair = (label, value) => h('div.item', null, h('span.grow', null, label), h('span.num.muted', null, value));
    out.push(h('h3', null, 'Snitt per tur'), h('div.card', null,
      pair('Sträcka', g.km(sum(r => r.distance) / rides.length)), pair('Tid', g.durationText(sum(g.rideDuration) / rides.length))));
  }
  out.push(h('h3', null, 'Kilometer per månad, senaste året'), monthChart());
  return out;
}

function monthChart() {
  const now = new Date();
  const months = Array.from({ length: 12 }, (_, i) => {
    const date = new Date(now.getFullYear(), now.getMonth() - 11 + i, 1), next = new Date(date.getFullYear(), date.getMonth() + 1, 1);
    const metres = S.rides.reduce((s, r) => s + (r.start >= +date && r.start < +next ? r.distance : 0), 0);
    return { metres, short: date.toLocaleDateString('sv-SE', { month: 'narrow' }), long: date.toLocaleDateString('sv-SE', { month: 'long', year: 'numeric' }) };
  });
  const max = Math.max(...months.map(m => m.metres), 1);
  const readout = h('output');
  const text = m => `${m.long}: ${g.km(m.metres, 0)}`;
  const buttons = months.map(m => h('button', { 'aria-label': text(m), onclick: () => pick(m), onpointerenter: () => pick(m) },
    h('i', { style: `height:${m.metres ? Math.max(2, m.metres / max * 100) : 0}%` })));
  function pick(m) {
    readout.textContent = text(m);
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', months[i] === m));
  }
  pick(months.findLast(m => m.metres) ?? months.at(-1));
  return h('div.card.chart', null, readout, h('div.bars', null, buttons),
    h('div.months', { 'aria-hidden': 'true' }, months.map(m => h('span', null, m.short.toUpperCase()))));
}

// ---------- Start ----------

// Höjden som syns ovanför tangentbordet, så att alla sökträffar går att nå
const fitKeyboard = () => document.documentElement.style.setProperty('--visible', `${visualViewport.height}px`);
visualViewport?.addEventListener('resize', fitKeyboard);

addEventListener('resize', placeCredits);

/** Laddar om till en ny version, men bara när inget pågår */
async function watchForUpdates() {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  const updating = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    if (updating && !S.points.length && !S.ride && !S.viewing && !document.querySelector('dialog')) location.reload();
  });
  try { updates = await sw.register('sw.js', { updateViaCache: 'none' }); } catch { /* appen fungerar ändå */ }
}

/** Visar trakten där du är vid start, om platsen redan är tillåten */
async function showSurroundings() {
  const permission = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
  if (permission?.state !== 'granted') return;
  const me = await whereAmI();
  if (me && !S.points.length && !S.viewing && !S.ride) map.setView([me.lat, me.lon], 10);
}

async function start() {
  render();
  try {
    [S.routes, S.rides] = await Promise.all([db.all('routes'), db.all('rides')]);
  } catch {
    toast('Sparade turer kunde inte läsas');
  }
  S.routes.sort((a, b) => b.updated - a.updated);
  S.rides.sort((a, b) => b.start - a.start);
  navigator.storage?.persist?.();
  watchForUpdates();

  // En inspelning som avbröts, t.ex. för att iOS stängde appen i bakgrunden
  const interrupted = S.rides.find(r => r.active);
  S.rides = S.rides.filter(r => !r.active);
  if (interrupted) {
    const resume = await ask({ title: 'Inspelningen avbröts', text: `”${interrupted.name}” är sparad fram till avbrottet. Vill du fortsätta på samma tur?`, ok: 'Fortsätt spela in', cancel: 'Avsluta och spara' });
    if (resume) beginRecording(interrupted); else keepRide(interrupted);
  }
  if (!openFromAddress() && !interrupted) showSurroundings();
}
start();
