'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app;
test.before(async () => { app = await start(); });
test.after(() => app?.stop());

test('Map library files are served with the right types', async () => {
  for (const [url, type] of [['/vendor/leaflet/leaflet.js', 'text/javascript'], ['/vendor/leaflet/leaflet.css', 'text/css'], ['/vendor/leaflet/images/marker-icon.png', 'image/png']]) {
    const res = await fetch(app.base + url);
    assert.equal(res.status, 200, url);
    assert.ok(res.headers.get('content-type').startsWith(type), url);
  }
});

test('Map library path traversal is refused', async () => {
  for (const url of ['/vendor/leaflet/../../server/app.js', '/vendor/leaflet/%2e%2e/%2e%2e/package.json', '/vendor/leaflet/images/..%2f..%2fleaflet.js', '/vendor/other.js']) {
    const res = await fetch(app.base + url);
    assert.equal(res.status, 404, url);
  }
});

test('Content policy allows only the map tile host for images', async () => {
  const csp = (await fetch(app.base + '/')).headers.get('content-security-policy');
  const img = csp.match(/img-src ([^;]*)/)[1];
  assert.equal(img, "'self' data: https://tile.openstreetmap.org");
  assert.ok(!csp.includes('*'));
});

test('New stylesheets are linked and served', async () => {
  const html = await (await fetch(app.base + '/')).text();
  for (const n of ['metro', 'geo', 'recipes']) {
    assert.ok(html.includes('/css/' + n + '.css'), n);
    const res = await fetch(app.base + '/css/' + n + '.css');
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').startsWith('text/css'));
  }
});
