import test from 'node:test';
import assert from 'node:assert/strict';
import * as g from '../geo.js';

const T = Date.UTC(2026, 5, 1, 10);
const fix = (lat, lon, speed = null, accuracy = 5) => ({ latitude: lat, longitude: lon, altitude: 100, speed, accuracy });
const pts = n => Array.from({ length: n }, (_, i) => ({ lat: 57 + i / 100, lon: 14, name: null }));

test('avkodar polyline', () => {
  // Googles kända exempel, i precision 5: delas därför med 10
  const p = g.decodePolyline('_p~iF~ps|U_ulLnnqC');
  assert.deepEqual(p[0].map(v => +(v * 10).toFixed(3)), [38.5, -120.2]);
});

test('inspelning: brus, hopp och dålig noggrannhet kastas', () => {
  const r = g.newRide(T);
  assert.equal(g.recordFix(r, fix(57, 14, 0, 80), T, T), null);
  assert.equal(g.recordFix(r, fix(57, 14), T - 60000, T), null);
  assert.equal(g.recordFix(r, fix(57, 14), T, T), 0);
  assert.equal(g.recordFix(r, fix(57.00001, 14), T + 1000, T + 1000), null);
  assert.equal(g.recordFix(r, fix(58, 14), T + 2000, T + 2000), null);
  const v = g.recordFix(r, fix(57.001, 14), T + 5000, T + 5000);
  assert.ok(Math.abs(v - 22.2) < 0.2);
  assert.equal(r.points.length, 2);
  assert.ok(Math.abs(g.averageSpeed(r) - 22.2) < 0.2);
});

test('kartlänkar', () => {
  const u = new URL(g.googleMapsURL(pts(20)));
  assert.equal(u.searchParams.get('waypoints').split('|').length, 9);
  assert.equal(g.googleSkipped(pts(20)), 9);
  const a = new URL(g.appleMapsURL(pts(5), true, true));
  assert.equal(a.searchParams.getAll('waypoint').length, 3);
  assert.equal(a.searchParams.get('avoid'), 'tolls,highways');
});

test('GPX skyddar specialtecken', () => {
  assert.match(g.routeGPX('Fika & <kaka>', pts(2), [[57, 14]], T), /Fika &amp; &lt;kaka&gt;/);
});

test('rundtur blir rutt med punkter på slingan och namngivna platser', () => {
  const ride = g.newRide(T);
  for (let i = 0; i <= 360; i++) {
    const a = i * Math.PI / 180;
    ride.points.push([57 + 0.1 * Math.sin(a), 14 + 0.18 * (1 - Math.cos(a)), 0, 20, T + i * 10000]);
  }
  ride.places.push({ lat: 57.1, lon: 14.18, name: 'Fik', time: T });
  const p = g.rideToPoints(ride);
  assert.ok(p.length >= 4 && p.length <= 26, String(p.length));
  assert.ok(p.some(x => x.name === 'Fik'));
});

test('tidstext', () => {
  assert.equal(g.durationText(5400), '1 h 30 min');
  assert.equal(g.durationText(3599), '1 h');
  assert.equal(g.clockText(3725), '1:02:05');
});

test('snittet blir inte för högt efter ett GPS-uppehåll', () => {
  const r = g.newRide(T);
  for (const s of [0, 1, 2, 302, 303]) g.recordFix(r, fix(57 + s * 0.0002, 14, 22), T + s * 1000, T + s * 1000);
  assert.equal(r.points.length, 5);
  assert.ok(Math.abs(g.averageSpeed(r) - 22.2) < 0.3);
});
