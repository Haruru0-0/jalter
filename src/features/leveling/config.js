// Leveling settings: the feature config (jsonb) of `leveling`, saved by /leveling config.
import { getFeature } from '../../db/settings.js';
import { CURVES } from './curve.js';

export const DEFAULTS = {
  curve: 'exponential',
  minXp: 15,
  maxXp: 25,
  cooldownSec: 60,
  rewardMode: 'stack',
  announceMode: 'text',
  announceChannelId: null,
  announceText: null,
  announceEmbed: null,
  voiceEnabled: false,
  voiceXp: 10,
  voiceMinMembers: 2,
  reactionEnabled: false,
  reactionXp: 5,
  reactionCooldownSec: 300,
};

export const RANGES = {
  minXp: [1, 1000],
  maxXp: [1, 1000],
  cooldownSec: [5, 3600],
  voiceXp: [1, 500],
  voiceMinMembers: [1, 20],
  reactionXp: [1, 500],
  reactionCooldownSec: [5, 3600],
};

/** The saved settings of a guild merged over the defaults. */
export async function readConfig(db, guildId) {
  const { config } = await getFeature(db, guildId, 'leveling');
  const saved = config && typeof config === 'object' ? config : {};
  return { ...DEFAULTS, ...saved };
}

/**
 * Checks a patch against the ranges and, after merging it over `current`, that minXp <= maxXp.
 * Returns the patch itself when it is fine, else the first key at fault and a reason
 * (`range`, `curve` or `min_gt_max`).
 */
export function checkConfig(patch, current = DEFAULTS) {
  const p = patch && typeof patch === 'object' ? patch : {};
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    if (p[key] === undefined || p[key] === null) continue;
    const v = p[key];
    if (!Number.isInteger(v) || v < min || v > max) return { ok: false, key, reason: 'range' };
  }
  if (p.curve !== undefined && !CURVES.includes(p.curve)) return { ok: false, key: 'curve', reason: 'curve' };
  const merged = { ...current, ...p };
  if (merged.minXp > merged.maxXp) {
    return { ok: false, key: p.maxXp !== undefined && p.minXp === undefined ? 'maxXp' : 'minXp', reason: 'min_gt_max' };
  }
  return { ok: true, patch: p };
}
