// Lists get a compact summary row; detailed visual analysis belongs on a report or focused screen.
import { h, api, format, short, card } from './ui.js';

const OPEN = new Set(['open', 'draft', 'planned', 'released', 'pending_approval', 'pending_finance', 'in_progress', 'confirmed', 'allocated', 'part_dispatched', 'part_received', 'partial', 'quarantine', 'pending']);

export async function insights(r) {
  const { rows } = await api(`/insights/${r.key}`);
  if (!rows.length) return null;
  const status = r.fields.find(f => ['status', 'result'].includes(f.name));
  const measure = ['total', 'amount', 'net', 'qty_planned', 'qty'].map(name => r.fields.find(f => f.name === name)).find(Boolean);
  const open = status ? rows.filter(row => OPEN.has(row[status.name])).length : null;
  const total = measure ? rows.reduce((sum, row) => sum + (Number(row[measure.name]) || 0), 0) : null;
  const items = [['Records', format(rows.length, 'number')]];
  if (open != null) items.push(['Open', format(open, 'number')]);
  if (total != null) items.push([measure.type === 'money' ? 'Total value' : `Total ${measure.label.toLowerCase()}`, measure.type === 'money' ? short(total) : format(total, 'number')]);
  return card(null, h('div', { class: 'summary-row' }, items.map(([label, value]) => h('div', {}, h('span', {}, label), h('b', {}, value)))));
}
