(function (BW) {
  'use strict';

  const { ymd, ws } = BW.clock;

  const LINES = [
    { id: 'L1', name: 'Line 1 · PET', short: 'PET', rated: 24000, c: 'var(--red)', tc: '#fff', P: .91, Q: .995, conv: 28 },
    { id: 'L2', name: 'Line 2 · Can', short: 'Can', rated: 36000, c: 'var(--blue)', tc: '#fff', P: .93, Q: .992, conv: 34 },
    { id: 'L3', name: 'Line 3 · Carton', short: 'Carton', rated: 12000, c: 'var(--amber)', tc: '#0e1116', P: .88, Q: .989, conv: 30 },
    { id: 'L4', name: 'Line 4 · Glass', short: 'Glass', rated: 18000, c: 'var(--green)', tc: '#fff', P: .86, Q: .981, conv: 26 }
  ];
  const LN = id => LINES.find(l => l.id === id);

  const SKUS = {
    CL300P: { n: 'Cola 300 ml PET', s: 'Cola 300', line: 'L1', pack: 24, ml: 300, price: 384, rec: 'cola', pk: 'pet300', life: 180, hsn: '2202 10 10', gst: 40 },
    SW500P: { n: 'Sparkling water 500 ml PET', s: 'Sparkling 500', line: 'L1', pack: 24, ml: 500, price: 360, rec: 'water', pk: 'pet500', life: 270, hsn: '2201 10 20', gst: 5 },
    LM330C: { n: 'Lemon soda 330 ml can', s: 'Lemon 330', line: 'L2', pack: 24, ml: 330, price: 720, rec: 'lemon', pk: 'canL', life: 365, hsn: '2202 10 20', gst: 40 },
    OR330C: { n: 'Orange fizz 330 ml can', s: 'Orange 330', line: 'L2', pack: 24, ml: 330, price: 720, rec: 'orange', pk: 'canO', life: 365, hsn: '2202 10 90', gst: 40 },
    MG200T: { n: 'Mango nectar 200 ml carton', s: 'Mango 200', line: 'L3', pack: 30, ml: 200, price: 450, rec: 'mango', pk: 'carton', life: 270, hsn: '2202 99 20', gst: 5 },
    JJ250G: { n: 'Jaljeera 250 ml glass', s: 'Jaljeera 250', line: 'L4', pack: 24, ml: 250, price: 288, rec: 'jaljeera', pk: 'glass', life: 180, hsn: '2202 10 90', gst: 40 }
  };

  const RECIPES = {
    cola: {
      brix: 10.8, co2: 3.7, ph: 2.5,
      items: [['WTR', 880], ['SUG', 105], ['CCN', 2.4], ['PHA', 0.6], ['CO2', 7.5]],
      steps: ['Dissolve sugar', 'Filter syrup', 'Dose acid and concentrate', 'Blend to Brix', 'Chill and deaerate', 'Carbonate', 'Fill'],
      ver: [['v3.2', 'Current, QA approved', 'Phosphoric acid 0.7 to 0.6 kg to hold pH 2.5'], ['v3.1', 'Superseded', 'Sugar 108 to 105 kg per 1,000 L']]
    },
    water: {
      brix: 0, co2: 4.0, ph: 4.8,
      items: [['WTR', 995], ['MIN', 0.2], ['CO2', 8]],
      steps: ['Mineral dosing', 'UV treatment', 'Chill', 'Carbonate', 'Fill'],
      ver: [['v1.4', 'Current, QA approved', 'CO₂ target 3.8 to 4.0 vol'], ['v1.3', 'Superseded', 'Mineral blend supplier change']]
    },
    lemon: {
      brix: 10.0, co2: 3.2, ph: 3.0,
      items: [['WTR', 900], ['SUG', 95], ['LMF', 1.8], ['CIT', 2.2], ['SBZ', 0.15], ['CO2', 7]],
      steps: ['Dissolve sugar', 'Filter syrup', 'Dose acid and flavour', 'Blend to Brix', 'Chill and deaerate', 'Carbonate', 'Fill'],
      ver: [['v2.6', 'Current, QA approved', 'Citric acid 2.4 to 2.2 kg after taste panel'], ['v2.5', 'Superseded', 'New lemon flavour lot qualified']]
    },
    orange: {
      brix: 11.5, co2: 2.8, ph: 3.1,
      items: [['WTR', 885], ['SUG', 110], ['ORC', 3], ['CIT', 2.5], ['SBZ', 0.15], ['CO2', 6.5]],
      steps: ['Dissolve sugar', 'Filter syrup', 'Dose acid and concentrate', 'Blend to Brix', 'Chill and deaerate', 'Carbonate', 'Fill'],
      ver: [['v2.1', 'Current, QA approved', 'Concentrate 3.2 to 3.0 kg for cost'], ['v2.0', 'Superseded', 'Launch formulation']]
    },
    mango: {
      brix: 15, co2: 0, ph: 3.8,
      items: [['WTR', 640], ['MPP', 220], ['SUG', 120], ['CIT', 2], ['ASC', 0.3]],
      steps: ['Thaw pulp', 'Dissolve sugar', 'Blend and homogenise', 'UHT at 95 °C', 'Cool', 'Aseptic fill'],
      ver: [['v4.0', 'Current, QA approved', 'Pulp 200 to 220 kg for fruit content claim'], ['v3.9', 'Superseded', 'Ascorbic acid added for colour']]
    },
    jaljeera: {
      brix: 4.5, co2: 2.5, ph: 3.4,
      items: [['WTR', 960], ['JJS', 12], ['BKS', 3], ['SUG', 30], ['CO2', 4]],
      steps: ['Hydrate spice blend', 'Filter', 'Blend to Brix', 'Chill', 'Light carbonation', 'Fill and crown'],
      ver: [['v1.7', 'Current, QA approved', 'Black salt 3.5 to 3.0 kg for sodium'], ['v1.6', 'Superseded', 'Spice blend mesh size change']]
    }
  };

  const PACKS = {
    pet300: [['PF3', 24], ['CAP', 24], ['LBC', 24], ['SHR', 0.035]],
    pet500: [['PF5', 24], ['CAP', 24], ['LBS', 24], ['SHR', 0.045]],
    canL: [['CNL', 24], ['CNE', 24], ['TRY', 1], ['SHR', 0.03]],
    canO: [['CNO', 24], ['CNE', 24], ['TRY', 1], ['SHR', 0.03]],
    carton: [['ACB', 30], ['STR', 30], ['SHP', 1]],
    glass: [['CRW', 24], ['LBJ', 24]]
  };

  // name, class, stock at 06:00, unit, reorder point, location, lot, days to expiry, supplier, cost ₹/unit, lead days, MOQ
  const INV = {
    SUG: ['Sugar S-30', 'Raw', 48600, 'kg', 30000, 'RM store A', 'SUG-2611-118', 330, 'Sweetfield Sugars', 42, 2, 10000],
    CCN: ['Cola concentrate', 'Raw', 900, 'kg', 200, 'Flavour room', 'CCN-2610-07', 150, 'Aroma Labs', 2400, 7, 100],
    LMF: ['Lemon flavour', 'Raw', 650, 'kg', 150, 'Flavour room', 'LMF-2611-02', 200, 'Aroma Labs', 1650, 7, 50],
    ORC: ['Orange concentrate', 'Raw', 310, 'kg', 400, 'Cold store 2', 'ORC-2611-05', 120, 'Citrus Pure', 1450, 7, 100],
    MPP: ['Mango pulp, Totapuri', 'Raw', 9800, 'kg', 18000, 'Cold store 1', 'MPP-2605-31', 160, 'Pulpco Foods', 78, 3, 5000],
    CIT: ['Citric acid', 'Raw', 1850, 'kg', 600, 'RM store B', 'CIT-2609-12', 500, 'Chemline', 120, 5, 500],
    PHA: ['Phosphoric acid', 'Raw', 380, 'kg', 150, 'RM store B', 'PHA-2608-03', 600, 'Chemline', 140, 5, 100],
    SBZ: ['Sodium benzoate', 'Raw', 140, 'kg', 50, 'RM store B', 'SBZ-2607-09', 420, 'Chemline', 190, 5, 50],
    ASC: ['Ascorbic acid', 'Raw', 60, 'kg', 25, 'RM store B', 'ASC-2610-01', 300, 'Chemline', 900, 5, 25],
    JJS: ['Jaljeera spice blend', 'Raw', 2400, 'kg', 800, 'Flavour room', 'JJS-2611-14', 110, 'Spice Route Blends', 380, 4, 200],
    BKS: ['Black salt', 'Raw', 900, 'kg', 200, 'RM store B', 'BKS-2610-06', 700, 'Spice Route Blends', 40, 4, 100],
    MIN: ['Mineral blend', 'Raw', 90, 'kg', 30, 'RM store B', 'MIN-2609-02', 540, 'Chemline', 650, 6, 25],
    CO2: ['CO₂, food grade', 'Raw', 11600, 'kg', 8000, 'Bulk tank', 'CO2-2612-11', 0, 'Gasline Industrial', 14, 1, 6000],
    WTR: ['Treated water', 'Utility', 186000, 'L', 60000, 'Tank TW-1', 'WT-log', 0, 'Water treatment plant', 0.08, 0, 1],
    PF3: ['PET preform 300 ml, 19 g', 'Pack', 1150000, 'pcs', 500000, 'PM store 1', 'PF3-2611-40', 0, 'Polypack Preforms', 2.1, 4, 50000],
    PF5: ['PET preform 500 ml, 24 g', 'Pack', 520000, 'pcs', 200000, 'PM store 1', 'PF5-2611-22', 0, 'Polypack Preforms', 2.6, 4, 50000],
    CAP: ['PCO 1881 closure', 'Pack', 1600000, 'pcs', 600000, 'PM store 1', 'CAP-2611-63', 0, 'Polypack Preforms', 0.55, 5, 100000],
    LBC: ['Label, Cola 300 ml', 'Pack', 1150000, 'pcs', 400000, 'PM store 2', 'LBC-2610-11', 0, 'Printline Labels', 0.32, 6, 50000],
    LBS: ['Label, Sparkling 500 ml', 'Pack', 480000, 'pcs', 200000, 'PM store 2', 'LBS-2610-04', 0, 'Printline Labels', 0.38, 6, 50000],
    SHR: ['Shrink film', 'Pack', 6500, 'kg', 2000, 'PM store 2', 'SHR-2611-09', 0, 'Flexifilm', 160, 5, 500],
    CNL: ['Printed can, Lemon 330 ml', 'Pack', 1100000, 'pcs', 400000, 'Can store', 'CNL-2611-15', 0, 'Canmet Packaging', 6.2, 10, 100000],
    CNO: ['Printed can, Orange 330 ml', 'Pack', 820000, 'pcs', 300000, 'Can store', 'CNO-2610-28', 0, 'Canmet Packaging', 6.2, 10, 100000],
    CNE: ['Can end 202', 'Pack', 1900000, 'pcs', 700000, 'Can store', 'CNE-2611-33', 0, 'Canmet Packaging', 1.4, 10, 100000],
    TRY: ['Corrugated tray', 'Pack', 82000, 'pcs', 25000, 'PM store 3', 'TRY-2611-07', 0, 'Boxcraft', 9, 3, 5000],
    ACB: ['Aseptic carton blank 200 ml', 'Pack', 560000, 'pcs', 200000, 'PM store 3', 'ACB-2610-19', 0, 'Asepta Packaging', 3.1, 12, 50000],
    STR: ['U-straw', 'Pack', 720000, 'pcs', 250000, 'PM store 3', 'STR-2609-30', 0, 'Asepta Packaging', 0.22, 8, 50000],
    SHP: ['Shipper carton', 'Pack', 26000, 'pcs', 8000, 'PM store 3', 'SHP-2611-02', 0, 'Boxcraft', 14, 3, 2000],
    CRW: ['Crown 26 mm', 'Pack', 600000, 'pcs', 300000, 'PM store 1', 'CRW-2611-08', 0, 'Crownseal', 0.35, 2, 50000],
    LBJ: ['Label, Jaljeera 250 ml', 'Pack', 760000, 'pcs', 300000, 'PM store 2', 'LBJ-2610-17', 0, 'Printline Labels', 0.28, 6, 50000]
  };

  const PLAN = {
    L1: [['CL300P', 7000], ['cip', 1.5, 'CIP and changeover'], ['SW500P', 5500], ['cip', 1.5, 'Changeover'], ['CL300P', 5000]],
    L2: [['LM330C', 12000], ['cip', 1, 'Changeover'], ['OR330C', 10000], ['cip', 2, 'CIP'], ['mnt', 3.5, 'Planned maintenance']],
    L3: [['MG200T', 4000], ['cip', 2, 'Aseptic sterilisation'], ['MG200T', 3400]],
    L4: [['JJ250G', 6000], ['cip', 1.5, 'Bottle washer CIP'], ['JJ250G', 4000], ['mnt', 5.4, 'Empties sorting']]
  };

  let woN = 1;
  const woId = () => 'WO-' + ymd(ws) + String(woN++).padStart(2, '0');
  LINES.forEach(l => PLAN[l.id].forEach(p => { if (SKUS[p[0]]) p[2] = woId(); }));

  const MPS3 = { CL300P: 24000, SW500P: 8000, LM330C: 22000, OR330C: 16000, MG200T: 4600, JJ250G: 12000 };
  const REASONS = [
    ['Filler valve fault', 'fill', 0],
    ['Crowner or capper jam', 'cap', 0],
    ['Label magazine empty', 'lab', 1],
    ['Bottle or can jam on conveyor', null, 1],
    ['Upstream syrup not ready', null, 1],
    ['Power dip', 'util', 0]
  ];
  const AMAP = {
    fill: { L1: 'A-102', L2: 'A-202', L3: 'A-302', L4: 'A-402' },
    cap: { L1: 'A-102', L2: 'A-203', L3: 'A-303', L4: 'A-402' },
    lab: { L1: 'A-103', L2: 'A-204', L3: 'A-303', L4: 'A-403' },
    util: { L1: 'A-903', L2: 'A-903', L3: 'A-903', L4: 'A-903' }
  };

  const ASSETS = [
    ['A-101', 'L1', 'Blow moulder', 92, 140],
    ['A-102', 'L1', 'Rinser, filler, capper', 88, 60],
    ['A-103', 'L1', 'Labeller', 95, 210],
    ['A-104', 'L1', 'Shrink wrapper', 90, 95],
    ['A-201', 'L2', 'Depalletiser', 97, 300],
    ['A-202', 'L2', 'Can filler', 91, 120],
    ['A-203', 'L2', 'Seamer', 86, 48],
    ['A-204', 'L2', 'Tray packer', 93, 170],
    ['A-301', 'L3', 'UHT steriliser', 89, 72],
    ['A-302', 'L3', 'Aseptic filler', 90, 130],
    ['A-303', 'L3', 'Straw applicator', 84, 36],
    ['A-401', 'L4', 'Bottle washer', 87, 90],
    ['A-402', 'L4', 'Filler and crowner', 78, 20],
    ['A-403', 'L4', 'Labeller', 92, 160],
    ['A-404', 'L4', 'Crate packer', 94, 260],
    ['A-901', 'UT', 'CIP skid', 96, 400],
    ['A-902', 'UT', 'Ammonia chiller', 91, 180],
    ['A-903', 'UT', 'Air compressor 2', 83, 30],
    ['A-904', 'UT', 'Boiler', 95, 500]
  ];
  const ASSET = id => ASSETS.find(a => a[0] === id);

  const PMTASK = {
    'A-402': 'Filler valve seals and crowner star wheel',
    'A-903': 'Air filter and oil change',
    'A-303': 'Cutter blade and glue nozzle',
    'A-203': 'Seamer roll and chuck inspection',
    'A-102': 'Capper chuck torque calibration',
    'A-301': 'Plate pack gasket inspection',
    'A-401': 'Caustic bath strainer clean'
  };

  const SPARES = [
    ['Crowner star wheel', 'A-402', 2, 1],
    ['Filler valve seal kit', 'A-102', 6, 4],
    ['Seamer chuck', 'A-203', 1, 2],
    ['UHT plate gasket set', 'A-301', 3, 2],
    ['Straw cutter blade', 'A-303', 4, 2],
    ['Compressor air filter', 'A-903', 1, 2],
    ['Labeller glue pump', 'A-103', 1, 1]
  ];

  const TECHS = ['R. Patil', 'S. Khan', 'A. Dsouza', 'M. Iyer'];
  const CIPTXT = {
    cip: 'Caustic wash at 1.5% and 75 °C, hot water rinse, then peracetic sanitiser. Change parts and labels are staged by the shift lead.',
    mnt: 'Planned window: lubrication, filler valve inspection and conveyor chain tension.'
  };

  const IQC = {
    SUG: [['ICUMSA colour', 'IU', 0, 100, 45], ['Moisture', '%', 0, 0.05, 0.03]],
    MPP: [['Brix', '°Bx', 14, 20, 16.2], ['Acidity', '%', 0.3, 0.6, 0.42], ['Micro', '', null, null, 'Pass']],
    CO2: [['Purity', '%', 99.9, 100, 99.96], ['Odour and taste', '', null, null, 'Pass']],
    PF3: [['Preform weight', 'g', 18.7, 19.3, 19.02], ['Visual defects', '', null, null, 'Pass']],
    PF5: [['Preform weight', 'g', 23.7, 24.3, 24.05], ['Visual defects', '', null, null, 'Pass']],
    ORC: [['Brix', '°Bx', 60, 66, 64.8], ['Micro', '', null, null, 'Pass']],
    _: [['Certificate of analysis', '', null, null, 'Pass'], ['Visual and pack integrity', '', null, null, 'Pass']]
  };

  const SUPS = [
    ['Sweetfield Sugars', 'Sugar', 97, 0.2, 1.8, 'A'],
    ['Pulpco Foods', 'Mango pulp', 88, 1.4, 4.6, 'B'],
    ['Aroma Labs', 'Flavours and concentrate', 96, 0.0, 0.5, 'A'],
    ['Citrus Pure', 'Orange concentrate', 84, 0.8, 3.1, 'B'],
    ['Polypack Preforms', 'Preforms and closures', 95, 0.6, -0.4, 'A'],
    ['Canmet Packaging', 'Cans and ends', 92, 0.3, 0.0, 'A'],
    ['Asepta Packaging', 'Cartons and straws', 90, 0.5, 1.2, 'B'],
    ['Gasline Industrial', 'CO₂', 98, 0.0, 0.0, 'A']
  ];

  const DIST = [
    ['Deccan FMCG Partners', 'Pune'],
    ['Metro Modern Trade DC', 'Mumbai'],
    ['Sahyadri Traders', 'Nashik'],
    ['Konkan Cool Drinks Agency', 'Ratnagiri'],
    ['Vidarbha Beverages Depot', 'Nagpur'],
    ['Panchganga Agencies', 'Kolhapur']
  ];

  const MTD = { CL300P: 148000, SW500P: 52000, LM330C: 126000, OR330C: 92000, MG200T: 58000, JJ250G: 72000 };
  const VAR = { CL300P: 2.1, SW500P: 0.4, LM330C: 1.6, OR330C: 3.2, MG200T: 4.8, JJ250G: -0.6 };
  const DRV = { CL300P: 'sugar', SW500P: 'preforms', LM330C: 'sugar', OR330C: 'orange concentrate', MG200T: 'mango pulp', JJ250G: 'spice blend' };
  const OEE13 = [79, 81, 77, 83, 80, 76, 82, 84, 78, 81, 83, 79, 80];
  const LOAD7 = [['L1', 138], ['L2', 146], ['L3', 121], ['L4', 102]];
  const PA = [1.05, 1.18, 1.46, 1.58, 1.60, 1.49, 1.12, 1.08, 1.15, 1.31, 1.19, 1.22];
  const PF = [1.10, 1.27, 1.58, 1.86, 1.95, 1.58, 1.18, 1.13, 1.21, 1.38, 1.25, 1.30];
  const CAP = 1.61;
  const MX = 2.1;
  const CHECK = [
    'CIP record signed by QA',
    'Labels and closures for next product staged',
    'Date coder set to new best-before',
    'Format parts changed and torqued',
    'First-off sample approved'
  ];

  BW.data = {
    LINES, LN, SKUS, RECIPES, PACKS, INV, PLAN, woId,
    MPS3, REASONS, AMAP, ASSETS, ASSET, PMTASK, SPARES, TECHS,
    CIPTXT, IQC, SUPS, DIST, MTD, VAR, DRV, OEE13, LOAD7,
    PA, PF, CAP, MX, CHECK
  };
})(window.BW = window.BW || {});
