// Network map data and the pure placing rules. The outline is in [longitude, latitude] pairs and is drawn only when street tiles cannot load.
const GEO = {
  outline: [
    [12.20, -5.77], [12.47, -5.02], [13.13, -4.78], [13.42, -4.90],
    [14.42, -4.96], [14.77, -4.30], [15.23, -4.30], [15.60, -4.08], [15.92, -3.38],
    [16.21, -2.20], [16.35, -1.15], [17.32, -0.06], [17.76, 0.54],
    [18.07, 2.96], [18.49, 3.56], [19.15, 3.66], [20.23, 4.18],
    [21.45, 4.33], [22.42, 4.13], [23.77, 4.78], [24.42, 5.11],
    [25.29, 5.03], [26.43, 5.13], [27.40, 5.16], [27.98, 4.40],
    [28.70, 4.51], [29.16, 4.39], [29.74, 4.61], [30.82, 3.67],
    [30.78, 2.39], [31.25, 2.11], [30.41, 1.21], [29.94, 0.53],
    [29.58, -0.01], [29.73, -0.88], [29.58, -1.39], [29.37, -1.51],
    [29.13, -2.10], [29.00, -2.71], [29.22, -3.08], [29.40, -4.45],
    [29.58, -5.67], [29.70, -6.65], [30.44, -7.08], [30.75, -8.19],
    [29.68, -8.49], [28.96, -8.48], [28.39, -9.12], [28.65, -9.83],
    [28.57, -10.76], [29.05, -11.82], [29.80, -12.15], [29.80, -13.45],
    [29.13, -13.50], [28.55, -12.87], [28.35, -12.57], [27.54, -12.28],
    [27.05, -11.90], [26.46, -11.95], [25.35, -11.34], [24.43, -11.27],
    [23.91, -11.72], [23.98, -10.87], [22.23, -11.08], [22.20, -10.12],
    [21.81, -9.29], [21.80, -7.28], [20.58, -7.30], [20.54, -6.92],
    [20.05, -6.94], [19.52, -7.14], [18.61, -7.03], [17.54, -7.51],
    [17.10, -7.54], [16.86, -6.55], [16.30, -6.06], [14.25, -5.88],
    [13.40, -5.85], [12.50, -6.09], [12.20, -5.77]
  ],
  cities: {
    Kinshasa: [-4.32, 15.31], Lubumbashi: [-11.66, 27.48], Matadi: [-5.82, 13.45],
    Goma: [-1.68, 29.23], Bukavu: [-2.51, 28.86], Kisangani: [0.52, 25.20],
    'Mbuji-Mayi': [-6.14, 23.59], Kananga: [-5.90, 22.42], Kolwezi: [-10.72, 25.47], Likasi: [-10.98, 26.74],
    Kalemie: [-5.93, 29.19], Mbandaka: [0.05, 18.26], Boma: [-5.85, 13.06], Butembo: [0.14, 29.29], Uvira: [-3.40, 29.14]
  },
  states: {
    Kinshasa: [-4.32, 15.31], 'Haut-Katanga': [-10.65, 27.46], 'Kongo Central': [-5.25, 14.46],
    'Nord-Kivu': [-0.66, 28.89], 'Sud-Kivu': [-3.17, 27.84], Tshopo: [0.42, 24.93],
    'Kasaï Oriental': [-6.04, 23.72], 'Kasaï Central': [-6.31, 22.52], Lualaba: [-10.43, 24.95]
  }
};
export default GEO;

/** [lat, lon] for a row: city first, then state centre. null when unknown or outside the DRC. */
export function place(row, geo = GEO) {
  if (!row || (row.country && row.country !== 'CD')) return null;
  return geo.cities[row.city?.trim()] || geo.states[row.state?.trim()] || null;
}

/** Offsets in pixels that spread `n` records sharing one spot: one stays put, the rest ring around it. */
export function fanOffsets(n, radius = 26) {
  if (n <= 1) return [{ dx: 0, dy: 0 }];
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
    return { dx: Math.round(Math.cos(a) * radius * 10) / 10, dy: Math.round(Math.sin(a) * radius * 10) / 10 };
  });
}

/** Offsets by item key for records on the same coordinates; stable whatever order they arrive in. */
export function fan(items, radius) {
  const spots = new Map();
  for (const it of items) {
    const k = it.at.join(',');
    spots.set(k, [...(spots.get(k) || []), it.key]);
  }
  const out = new Map();
  for (const keys of spots.values()) {
    const offs = fanOffsets(keys.length, radius);
    keys.sort().forEach((key, i) => out.set(key, offs[i]));
  }
  return out;
}

export const LOOKS = {
  done: 'Done', now: 'In progress', waiting: 'Waiting', problem: 'Needs attention', locked: 'Not yet open', not_needed: 'Not needed'
};
const FROM_STATE = { failed: 'problem', blocked: 'problem', delayed: 'problem', on_hold: 'problem', awaiting_approval: 'waiting', not_started: 'waiting' };

/** The look of an open order: its current station's look, else a plain reading of the older state. */
export function lookOf(order) {
  const at = order?.stations?.find(st => st.key === order.at);
  if (at?.look && LOOKS[at.look]) return at.look;
  return FROM_STATE[order?.state] || 'now';
}

/** Stroke class and dash for a look, so colour is never the only signal. */
export function lineStyle(look) {
  const known = LOOKS[look] ? look : 'now';
  return { look: known, cls: `gm-line-${known}`, dash: { problem: '2 7', waiting: '10 8', locked: '4 6' }[known] || null, label: LOOKS[known] };
}

/** True when the street map should give way to the outline: tiles keep failing, or none arrived in time. */
export function tilesFailed({ errors = 0, loaded = 0, waitedMs = 0 }) {
  return loaded === 0 && (errors >= 3 || waitedMs >= 10000);
}

/** One plain sentence for an order that has no headline yet. */
export function orderSentence(order, stages = []) {
  if (order?.headline?.sentence) return order.headline.sentence;
  const stage = stages.find(st => st.key === order?.at)?.label;
  return stage ? `This order is at ${stage}.` : 'This order is open.';
}
