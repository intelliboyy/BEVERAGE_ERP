'use strict';
// CSV, XLSX and PDF writers with no third-party dependencies.
const fx = require('./fx');
const zlib = require('node:zlib');

const COMPANY = process.env.ERP_COMPANY_NAME || 'Brimworks Beverages SARL';

/* A table is {title, subtitle, columns:[{key,label,type}], rows:[{}], totals?:{}} */

const isNum = v => typeof v === 'number' && Number.isFinite(v);
// Text beginning with these characters is executed as a formula by spreadsheet programs.
const defang = s => (/^[=+\-@\t\r]/.test(s) ? "'" + s : s);
const text = v => (v == null ? '' : String(v));

function csv(t) {
  const cell = v => {
    const s = isNum(v) ? String(v) : defang(text(v));
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const value = (row, col) => t.currency === 'CDF' && col.type === 'money' && isNum(row[col.key]) ? fx.cdf(row[col.key]) : row[col.key];
  const rows = [t.columns.map(c => c.label), ...t.rows.map(r => t.columns.map(c => value(r, c)))];
  if (t.totals) rows.push(t.columns.map(c => value(t.totals, c)));
  return Buffer.from('﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n');
}

/* ---------- XLSX ---------- */

function zip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content);
    const packed = zlib.deflateRawSync(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0x21, 12); // 1980-01-01
    head.writeUInt32LE(zlib.crc32(data), 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    head.copy(dir, 6, 4, 30);
    dir.writeUInt32LE(offset, 42);
    parts.push(head, Buffer.from(name), packed);
    central.push(dir, Buffer.from(name));
    offset += 30 + name.length + packed.length;
  }
  const size = central.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

const xml = s => text(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
const colName = i => (i >= 26 ? colName(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));

function xlsx(t) {
  // styles: 0 normal, 1 bold, 2 money
  const cell = (v, ref, style) =>
    isNum(v)
      ? `<c r="${ref}" s="${style}"><v>${v}</v></c>`
      : `<c r="${ref}" s="${style === 2 ? 0 : style}" t="inlineStr"><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
  const rows = [
    [{ v: COMPANY, s: 1 }],
    [{ v: t.title, s: 1 }],
    [{ v: t.subtitle || '', s: 0 }],
    [],
    t.columns.map(c => ({ v: c.label, s: 1 })),
    ...t.rows.map(r => t.columns.map(c => ({ v: r[c.key], s: c.type === 'money' ? 2 : 0 }))),
    ...(t.totals ? [t.columns.map(c => ({ v: t.totals[c.key], s: c.type === 'money' ? 2 : 1 }))] : [])
  ];
  const sheet =
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="5" topLeftCell="A6" state="frozen"/></sheetView></sheetViews>' +
    `<cols>${t.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="18" customWidth="1"/>`).join('')}</cols><sheetData>` +
    rows.map((r, y) => `<row r="${y + 1}">${r.map((c, x) => cell(c.v, colName(x) + (y + 1), c.s)).join('')}</row>`).join('') +
    '</sheetData></worksheet>';
  const ns = 'http://schemas.openxmlformats.org';
  return zip([
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${ns}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="${ns}/spreadsheetml/2006/main">${t.currency === 'CDF' ? '<numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;CDF &quot;#,##0.00"/></numFmts>' : ''}<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="${t.currency === 'CDF' ? 164 : 4}" applyNumberFormat="1"/></cellXfs></styleSheet>`],
    ['xl/worksheets/sheet1.xml', sheet]
  ]);
}

/* ---------- PDF ---------- */

// The built-in PDF fonts cover Latin-1 only, so the rupee sign and similar are transliterated.
const latin = s => text(s).replaceAll('₹', 'Rs.').replaceAll('₂', '2').replace(/[–—]/g, '-').replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
const esc = s => latin(s).replace(/[\\()]/g, c => '\\' + c);
const money = (v, currency = fx.base()) => (isNum(v) ? currency === 'CDF' ? fx.cdf(v) : v.toLocaleString('en-IN', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }) : text(v));
const show = (v, type, currency) => (type === 'money' ? money(v, currency) : isNum(v) ? v.toLocaleString(currency === 'CDF' ? 'en-US' : 'en-IN') : text(v));

/** Landscape for wide tables. `meta` is a list of [label, value] pairs printed above the table. */
function pdf(t) {
  const wide = t.columns.length > 6;
  const [W, H] = wide ? [842, 595] : [595, 842];
  const M = 36;
  const weights = t.columns.map(c => (['money', 'number'].includes(c.type) ? 1 : 1.6));
  const unit = (W - 2 * M) / weights.reduce((a, b) => a + b, 0);
  const widths = weights.map(w => w * unit);
  const pages = [];
  let out;
  let y;

  const put = (x, yy, s, size = 9, bold = false) => out.push(`BT /F${bold ? 2 : 1} ${size} Tf ${x.toFixed(1)} ${yy.toFixed(1)} Td (${esc(s)}) Tj ET`);
  const rule = (yy, w = 0.5) => out.push(`${w} w ${M} ${yy} m ${W - M} ${yy} l S`);
  const fit = (s, width) => {
    const max = Math.floor(width / 4.7);
    return s.length > max ? s.slice(0, Math.max(1, max - 2)) + '..' : s;
  };
  const row = (values, bold) => {
    let x = M;
    values.forEach((v, i) => {
      const s = fit(latin(v), widths[i]);
      const right = ['money', 'number'].includes(t.columns[i].type);
      put(right ? x + widths[i] - s.length * 4.6 - 4 : x, y, s, 9, bold);
      x += widths[i];
    });
  };
  const newPage = () => {
    out = [];
    pages.push(out);
    y = H - M - 4;
    put(M, y, COMPANY, 14, true);
    y -= 18;
    put(M, y, t.title, 11, true);
    if (t.subtitle) { y -= 13; put(M, y, t.subtitle, 8); }
    y -= 10;
    rule(y, 1.2);
    y -= 14;
  };
  const header = () => {
    row(t.columns.map(c => c.label), true);
    y -= 5;
    rule(y, 0.8);
    y -= 12;
  };

  newPage();
  for (const [k, v] of t.meta || []) {
    put(M, y, k, 9, true);
    put(M + 110, y, text(v));
    y -= 13;
  }
  if (t.meta?.length) y -= 8;
  header();
  for (const r of t.rows) {
    if (y < M + 30) { newPage(); header(); }
    row(t.columns.map(c => show(r[c.key], c.type, t.currency)));
    y -= 14;
  }
  if (t.totals) {
    rule(y + 9, 0.8);
    y -= 4;
    row(t.columns.map(c => show(t.totals[c.key], c.type, t.currency)), true);
    y -= 14;
  }
  for (const [k, v] of t.summary || []) {
    if (y < M + 30) newPage();
    put(W - M - 200, y, k, 9, true);
    const s = money(v, t.currency);
    put(W - M - s.length * 4.6 - 4, y, s, 9, true);
    y -= 14;
  }
  for (const note of t.notes || []) {
    if (y < M + 30) newPage();
    put(M, y, `Note: ${note}`, 8);
    y -= 13;
  }
  const fr = t.lang === 'fr';
  const stamp = `${fr ? 'Généré le' : 'Generated'} ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC${t.by ? (fr ? ' par ' : ' by ') + t.by : ''}`;
  pages.forEach((p, i) => {
    out = p;
    put(M, 22, stamp, 7);
    put(W - M - 60, 22, `Page ${i + 1} ${fr ? 'sur' : 'of'} ${pages.length}`, 7);
  });

  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'];
  const kids = [];
  for (const p of pages) {
    const stream = p.join('\n');
    const id = objs.length + 1;
    kids.push(`${id} 0 R`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${id + 1} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let body = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = Buffer.byteLength(body, 'latin1');
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}

// Route callers pass lang and cur on the table. Invoice amounts retain their statutory currency.
function presentation(table) {
  if (!table.cur && table.lang !== 'fr') return table;
  const tr = table.lang === 'fr' ? require('../web/js/i18n.js').translateFr : value => value;
  const source = table.currency || fx.base();
  const currency = ['USD', 'CDF', 'INR'].includes(table.cur) && !/^Tax Invoice /.test(table.title) ? table.cur : source;
  const rates = new Map([[currency, 1]]);
  function scale(from) {
    if (!rates.has(from)) rates.set(from, fx.rate(from) / fx.rate(currency));
    return rates.get(from);
  }
  const columns = table.columns.map(c => ({ ...c, label: tr(c.label) + (c.type === 'money' && currency !== source ? ' (' + currency + ')' : '') }));
  const row = r => {
    const out = { ...r };
    for (const c of columns) {
      if (c.type === 'money' && isNum(r[c.key])) out[c.key] = Math.round(r[c.key] * scale(r.currency || source) * 100) / 100;
      if (c.type === 'status' || (table.lang === 'fr' && typeof r[c.key] === 'string' && c.type !== 'money')) out[c.key] = tr(r[c.key]);
    }
    return out;
  };
  return { ...table, columns, currency, title: tr(table.title), notes: table.notes?.map(tr), subtitle: table.subtitle?.replace('Amounts in ' + source, (table.lang === 'fr' ? 'Montants en ' : 'Amounts in ') + currency),
    rows: table.rows.map(row), totals: table.totals && row(table.totals), meta: table.meta?.map(([k,v]) => [tr(k), v]),
    summary: table.summary?.map(([k,v]) => [tr(k), isNum(v) ? v * scale(source) : v]) };
}

const FORMATS = {
  csv: { make: t => csv(presentation(t)), mime: 'text/csv; charset=utf-8' },
  xlsx: { make: t => xlsx(presentation(t)), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  pdf: { make: t => pdf(presentation(t)), mime: 'application/pdf' }
};

module.exports = { csv, xlsx, pdf, FORMATS, COMPANY };
