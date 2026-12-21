'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start } = require('./helpers');

const banned = /\b(?:demo|sample|dummy|mock|fake|fixture|test\s+data|placeholder|simulated)\b/i;
const quoted = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
const sourceTokens = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/g;

function wording(text, source, hits) {
  const match = String(text).replace(/\b(?:lab|first-off)\s+sample\b/gi, '').match(banned);
  if (match) hits.push(source + ' contains "' + match[0] + '"');
}

let app;
test.before(async () => { app = await start(); });
test.after(() => app?.stop());

test('Served ERP text follows the company wording rules', async () => {
  const hits = [];
  const web = path.join(__dirname, '..', 'web');
  for (const name of fs.readdirSync(web, { recursive: true })) {
    const ext = path.extname(name);
    if (!['.js', '.css', '.html'].includes(ext)) continue;
    const url = '/' + name.replaceAll(path.sep, '/');
    const res = await fetch(app.base + url);
    assert.equal(res.status, 200, url);
    const body = await res.text();
    if (ext === '.js' || ext === '.css') {
      for (const match of body.matchAll(sourceTokens)) {
        if (match[0].startsWith('//') || match[0].startsWith('/*')) continue;
        // The name of the HTML attribute, not text anyone reads.
        if (match[0] === "'placeholder'") continue;
        const line = body.slice(0, match.index).split('\n').length;
        wording(match[0], url + ':' + line, hits);
      }
    } else {
      const visible = body.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, tag => (tag.match(quoted) || []).join(' '));
      wording(visible, url, hits);
    }
  }
  assert.deepEqual(hits, []);
});

test('Seeded records, report output and printed documents follow the company wording rules', async () => {
  const hits = [];
  const { db } = app;
  const identifier = name => '"' + name.replaceAll('"', '""') + '"';
  for (const { name } of db.all("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
    for (const column of db.all('PRAGMA table_info(' + identifier(name) + ')').filter(c => /TEXT/i.test(c.type))) {
      const key = identifier(column.name);
      for (const row of db.all('SELECT DISTINCT ' + key + ' value FROM ' + identifier(name) + ' WHERE ' + key + ' IS NOT NULL')) {
        wording(row.value, name + '.' + column.name, hits);
      }
    }
  }
  const md = await app.signIn('md');
  const me = await md.get('/api/me');
  assert.equal(me.status, 200);
  wording(JSON.stringify(me.data), '/api/me', hits);
  for (const { key } of me.data.reports) {
    const url = '/api/reports/' + key;
    const report = await md.get(url);
    assert.equal(report.status, 200, url);
    wording(JSON.stringify(report.data), url, hits);
    const csv = await md.get(url + '?format=csv');
    assert.equal(csv.status, 200, url + '?format=csv');
    wording(csv.buffer.toString(), url + '?format=csv', hits);
  }
  for (const [key, where] of [['invoices', '1=1'], ['dispatches', 'invoice_id IS NULL']]) {
    const id = db.val('SELECT id FROM ' + key + ' WHERE ' + where + ' LIMIT 1');
    assert.ok(id, key);
    const url = '/api/print/' + key + '/' + id;
    const print = await md.get(url);
    assert.equal(print.status, 200, url);
    const pdf = print.buffer.toString('latin1');
    assert.match(pdf, /^%PDF-/);
    assert.match(pdf, /\) Tj/, url);
    wording(pdf, url, hits);
  }
  assert.deepEqual([...new Set(hits)], []);
});
