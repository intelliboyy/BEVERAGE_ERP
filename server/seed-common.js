'use strict';
// Records both starting data sets share: item names, people photos, vehicles, customers and delivery locations.
const db = require('./db');
const { cities, communes } = require('./destinations');

/** Scientific or technical names by item code. They replace the trade names in the plant catalogue. */
const NAMES = {
  CL300P: 'Carbonated caramel beverage (E150d), 300 ml', SW500P: 'Carbonated mineral water, 500 ml', LM330C: 'Citrus limon beverage, carbonated, 330 ml',
  OR330C: 'Citrus sinensis beverage, carbonated, 330 ml', MG200T: 'Mangifera indica nectar, 200 ml', JJ250G: 'Zingiber officinale and Tamarindus indica beverage, 250 ml',
  RFN500: 'Mangifera indica nectar, 500 ml', RCN500: 'Citrus sinensis nectar, 500 ml',
  SUG: 'Sucrose, S-30 grade', CCN: 'Caramel beverage concentrate (E150d)', LMF: 'Citrus limon essential oil', ORC: 'Citrus sinensis concentrate', MPP: 'Mangifera indica pulp',
  CIT: 'Citric acid monohydrate (E330)', PHA: 'Phosphoric acid (E338)', SBZ: 'Sodium benzoate (E211)', ASC: 'Ascorbic acid (E300)', JJS: 'Zingiber officinale and Tamarindus indica extract',
  BKS: 'Sodium chloride, mineral grade', MIN: 'Mineral salts blend', CO2: 'Carbon dioxide, food grade (E290)', WTR: 'Water, treated', PF3: 'PET preform, 300 ml', PF5: 'PET preform, 500 ml',
  CAP: 'HDPE closure, PCO 1881', LBC: 'BOPP label, 300 ml', LBS: 'BOPP label, 500 ml', LBJ: 'Paper label, 250 ml', CNL: 'Aluminium can, 330 ml (Citrus limon)', CNO: 'Aluminium can, 330 ml (Citrus sinensis)',
  FNC: 'Mangifera indica concentrate, 65 °Brix', FNS: 'Sucrose, refined', FNB: 'PET bottle, 500 ml (Mangifera indica)', FNK: 'HDPE closure, 28 mm (Mangifera indica)', FNL: 'BOPP label, 500 ml (Mangifera indica)',
  CNC: 'Citrus sinensis concentrate, 65 °Brix', CNB: 'PET bottle, 500 ml (Citrus sinensis)', CNK: 'HDPE closure, 28 mm (Citrus sinensis)', CNL5: 'BOPP label, 500 ml (Citrus sinensis)'
};

const PHOTOS = { md: 6, finance: 7, quality: 5, plant: 8, lubumbashi: 1, sales: 3, hr: 4, buyer: 2 };
const photoOf = key => (PHOTOS[key] ? `/img/people/${PHOTOS[key]}.jpg` : null);

const VEHICLES = [
  // plate, name, type, capacity kg, litres per 100 km, condition, fixed cost CDF, driver, status, plant, summary
  ['KN 4821 BC', 'Isuzu NPR box truck', 'truck_light', 3500, 14, 92, 38000, 'Martin Luyeye', 'available', 0, 'City and Kongo Central deliveries'],
  ['KN 5507 BD', 'Hino 500 curtain truck', 'truck_medium', 9000, 22, 88, 62000, 'Trésor Makiese', 'available', 0, 'Regional loads with a tail lift'],
  ['KN 6130 BF', 'Mercedes Actros articulated truck', 'truck_heavy', 30000, 34, 90, 118000, 'Guy Mputu', 'available', 0, 'Full loads on the Matadi corridor'],
  ['KN 3342 BA', 'Toyota HiAce van', 'van', 1200, 10, 95, 21000, 'Fiston Nsimba', 'available', 0, 'Small urgent deliveries in Kinshasa'],
  ['KN 2915 AZ', 'Isuzu FVR truck', 'truck_medium', 8000, 24, 61, 58000, 'Didier Lema', 'maintenance', 0, 'Brake service under way'],
  ['HK 1184 AC', 'Isuzu NQR box truck', 'truck_light', 4500, 15, 91, 41000, 'Serge Kasongo', 'available', 1, 'Lubumbashi and Likasi rounds'],
  ['HK 2076 AD', 'Scania P360 truck', 'truck_heavy', 28000, 33, 86, 112000, 'Blaise Ngoie', 'available', 1, 'Full loads to Kolwezi and Kasaï'],
  ['HK 3309 AE', 'Ford Transit van', 'van', 1300, 11, 94, 22000, 'Papy Mwansa', 'available', 1, 'Small deliveries across Haut-Katanga']
];
function fleet(sites) {
  for (const [plate, name, type, capacity_kg, fuel_l_per_100km, condition_pct, fixed, driver, status, site, summary] of VEHICLES) {
    db.insert('vehicles', { plate, name, type, photo: `/img/vehicles/${type}.jpg`, capacity_kg, fuel_l_per_100km, condition_pct, fixed_cost: fixed * 100, driver, status, home_site_id: sites[site], summary });
  }
}

const STATES = { Kinshasa: 'Kinshasa', Lubumbashi: 'Haut-Katanga', Matadi: 'Kongo Central', Goma: 'Nord-Kivu', Bukavu: 'Sud-Kivu', Kisangani: 'Tshopo', 'Mbuji-Mayi': 'Kasaï Oriental',
  Kananga: 'Kasaï Central', Kolwezi: 'Lualaba', Likasi: 'Haut-Katanga', Kalemie: 'Tanganyika', Mbandaka: 'Équateur', Boma: 'Kongo Central' };
const TRADES = ['Distribution', 'Comptoir', 'Négoce', 'Dépôts', 'Marchés', 'Alimentation', 'Établissements', 'Grossiste', 'Maison', 'Centrale'];
const HOUSES = ['Lukusa', 'Mwinda', 'Kabeya', 'Elikya', 'Tshala', 'Mabele', 'Bolingo', 'Kimvula', 'Lwamba', 'Nsanga', 'Mokili', 'Kitenge'];
const STREETS = ['du Commerce', 'de la Paix', 'du Marché', 'des Entrepôts', 'du Port', 'de la Gare'];

/** Adds customers in every listed city until there are `total`. */
function customers(total) {
  const names = Object.keys(STATES);
  for (let i = db.val('SELECT COUNT(*) FROM customers'), n = 0; i < total; i++, n++) {
    const city = names[n % names.length];
    db.insert('customers', { name: `${TRADES[Math.floor(n / HOUSES.length)]} ${HOUSES[n % HOUSES.length]} SARL`, city, state: STATES[city], country: 'CD',
      credit_limit: (90 + (n * 17) % 160) * 1e8, gstin: `A2632${String(100 + i)}N`, phone: '+243820141' + String(i).padStart(3, '0'),
      address: `${12 + (n * 7) % 180} avenue ${STREETS[n % STREETS.length]}, ${city}` });
  }
}

/** One delivery point per customer, and a second depot for every third. */
function locations() {
  const areas = { Kinshasa: ['Limete', 'Gombe', 'Ngaliema', 'Masina'], Lubumbashi: ['Kampemba', 'Katuba', 'Kenya', 'Ruashi'] };
  for (const c of db.all('SELECT * FROM customers ORDER BY id')) {
    for (let k = 0; k < (c.id % 3 ? 1 : 2); k++) {
      const area = areas[c.city]?.[(c.id + k) % 4];
      const base = communes[area] || cities[c.city];
      const shift = n => ((c.id * n + k * 11) % 21 - 10) / 1000;
      db.insert('locations', { customer_id: c.id, name: `${c.name} - ${area || c.city}${k ? ' depot' : ''}`, address: c.address, city: c.city, state: c.state,
        lat: base ? Math.round((base[0] + shift(5)) * 1e4) / 1e4 : null, lon: base ? Math.round((base[1] + shift(13)) * 1e4) / 1e4 : null });
    }
  }
}

module.exports = { NAMES, photoOf, fleet, customers, locations };
