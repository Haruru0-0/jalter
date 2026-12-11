export const CURVES = ['linear', 'exponential', 'flat'];

/** XP needed to go from `level` to `level + 1`. */
export function xpToNext(level, curve) {
  switch (curve) {
    case 'exponential': return 5 * level * level + 50 * level + 100;
    case 'linear': return 100 + 50 * level;
    case 'flat': return 300;
    default: throw new Error(`Unknown curve: ${curve}`);
  }
}

/** Total XP needed to reach `level` (0 for level 0). */
export function xpForLevel(level, curve) {
  let total = 0;
  for (let l = 0; l < level; l++) total += xpToNext(l, curve);
  return total;
}

export function levelFromXp(xp, curve) {
  return progress(xp, curve).level;
}

export function progress(xp, curve) {
  let left = Math.max(0, Math.floor(Number(xp) || 0));
  let level = 0;
  let needed = xpToNext(0, curve);
  while (left >= needed) {
    left -= needed;
    level++;
    needed = xpToNext(level, curve);
  }
  return { level, into: left, needed };
}
