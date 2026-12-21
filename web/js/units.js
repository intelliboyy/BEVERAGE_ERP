// One place that writes a quantity with its unit: "1 bottle", "10,000 bottles", "25 kg".
const SHORT = new Set(['km', 'kg', 'g', 'mg', 'l', 'ml', 'cl', 'm', 'cm', 'mm', 'mt', 'ltr', 'pcs', 'nos', 'sqm', 'cbm']);

export function unitWord(uom, count) {
  const word = String(uom ?? '').trim();
  if (!word || Number(count) === 1 || SHORT.has(word.toLowerCase()) || !/^[a-z][a-z ]*[a-z]$/.test(word)) return word;
  if (/(s|x|z|ch|sh)$/.test(word)) return /s$/.test(word) ? word : word + 'es';
  if (/[^aeiou]y$/.test(word)) return word.slice(0, -1) + 'ies';
  return word + 's';
}

export const withUnit = (count, uom, text) => [text ?? count, unitWord(uom, count)].filter(Boolean).join(' ');

// "Brimworks Beverages SARL - Kinshasa" reads "Kinshasa plant" on order screens.
export const plantName = name => {
  const place = String(name ?? '').split(' - ').pop().trim();
  return !place ? 'Plant' : /plant$/i.test(place) ? place : `${place} plant`;
};
