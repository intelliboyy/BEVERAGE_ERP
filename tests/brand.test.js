'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join('web', file), 'utf8');

test('document identifies VISIO-IT and mounts the theme layers', () => {
  const html = read('index.html');
  assert.match(html, /<title>VISIO-IT<\/title>/);
  assert.match(html, /name="apple-mobile-web-app-title" content="VISIO-IT"/);
  assert.match(html, /rel="icon" href="\/img\/logo.svg"/);
  assert.match(html, /<body>\s*<div class="aurora" aria-hidden="true">[\s\S]*?<\/div>\s*<div id="root">/);
  assert.match(html, /href="\/css\/home.css">\s*<link rel="stylesheet" href="\/css\/plant.css">/);
});

test('sign-in and shell carry the product name and logo', () => {
  assert.match(read('js/auth.js'), /Sign in to VISIO-IT/);
  assert.match(read('js/app.js'), /h\('b', \{\}, 'VISIO-IT'\)/);
  assert.match(read('js/app.js'), /id: 'toolbar-title' \}, 'VISIO-IT'/);
  assert.match(read('js/nav.js'), /\|\| 'VISIO-IT'/);
  assert.ok(read('js/app.js').includes('/img/logo.svg'));
  assert.ok(read('js/auth.js').includes('/img/wordmark.svg'));
  for (const file of ['logo.svg', 'wordmark.svg']) assert.match(read('img/' + file), /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
});

test('web copy reserves Brimworks for the company name', () => {
  for (const file of fs.readdirSync('web', { recursive: true }).filter(f => /\.(js|html|css)$/.test(f))) {
    const copy = read(file).replaceAll('Brimworks Beverages SARL', '').replaceAll('brimworks-theme', '');
    assert.doesNotMatch(copy, /brimworks/i, file);
  }
});

test('phone dialogs keep square bottom corners after shared control styles', () => {
  const css = read('css/app.css');
  const phone = css.match(/@media \(max-width: 700px\) \{[\s\S]*?\n\}/)[0];
  assert.match(phone, /dialog, dialog\.sheet \{ border-radius: 22px 22px 0 0;/);
  const later = css.slice(css.indexOf(phone) + phone.length);
  assert.doesNotMatch(later, /(?:^|\n)dialog\s*(?:,[^{]+)?\s*\{[^}]*border-radius:/);
});
