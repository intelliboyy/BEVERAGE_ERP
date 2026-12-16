// Plant screens show one plant at a time: Plant 1 unless the user picks another.
import { pills } from './ui.js';

let chosen = null;
export const showPlant = siteId => { chosen = siteId; };

/** The lines of the chosen plant, with a switcher when the user can see more than one. */
export function onePlant(lines, refresh) {
  const plants = [...new Map(lines.map(l => [l.site_id, l.site]))];
  const siteId = plants.some(([id]) => id === chosen) ? chosen : plants[0]?.[0];
  return {
    siteId,
    lines: lines.filter(l => l.site_id === siteId),
    switcher: plants.length > 1 ? pills(plants, siteId, id => { showPlant(id); refresh(); }) : null
  };
}
