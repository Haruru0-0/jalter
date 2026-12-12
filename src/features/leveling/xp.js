// Awards XP for one event: reads the config, applies the source's cooldown, adds the XP.
import { readConfig } from './config.js';
import { levelFromXp } from './curve.js';
import { announceLevelUp } from './levelup.js';
import { addXp, claimCooldown } from './store.js';
import { syncRewardRoles } from './rewards.js';

// 55 s (not 60) so a ~60 s voice tick with jitter is never skipped.
const VOICE_COOLDOWN_SEC = 55;
const COLUMN = { text: 'last_text_at', reaction: 'last_reaction_at', voice: 'last_voice_at' };

/**
 * Returns `{ before, after, levelBefore, levelAfter }`, or null when skipped (cooldown).
 * `ctx.rand` (default Math.random) makes the roll testable. `ctx.now` may return a Date or
 * epoch milliseconds (so `Date.now` works); it is normalised once below.
 * When the level changes (either direction) the member's reward roles are synced before returning;
 * when it rose, one level-up message is sent (however many levels were gained).
 */
export async function awardXp(ctx, { guild, member, userId, channelId, source, amount }) {
  const column = COLUMN[source];
  if (!column) throw new Error(`unknown XP source: ${source}`);
  const id = userId ?? member?.id;
  if (!id) return null;
  const cfg = await readConfig(ctx.db, guild.id);
  const at = new Date(ctx.now?.() ?? Date.now());
  const cooldown = source === 'text' ? cfg.cooldownSec : source === 'reaction' ? cfg.reactionCooldownSec : VOICE_COOLDOWN_SEC;
  if (!(await claimCooldown(ctx.db, guild.id, id, column, cooldown, at))) return null;

  let gain = amount;
  if (gain === undefined) {
    if (source === 'text') {
      const rand = ctx.rand ?? Math.random;
      gain = cfg.minXp + Math.floor(rand() * (cfg.maxXp - cfg.minXp + 1));
    } else {
      gain = source === 'reaction' ? cfg.reactionXp : cfg.voiceXp;
    }
  }
  const { before, after } = await addXp(ctx.db, guild.id, id, gain);
  const levelBefore = levelFromXp(before, cfg.curve);
  const levelAfter = levelFromXp(after, cfg.curve);
  if (levelBefore !== levelAfter) {
    // The XP is already saved: a failed role sync must never undo or break the award.
    try {
      await syncRewardRoles(ctx, guild, member?.id ? member : { id });
    } catch (err) {
      console.warn(`Leveling reward sync after award failed: ${err?.message ?? err}`);
    }
  }
  // announceLevelUp never throws.
  if (levelAfter > levelBefore) {
    await announceLevelUp(ctx, { guild, member, userId: id, level: levelAfter, xp: after, channelId, source });
  }
  return { before, after, levelBefore, levelAfter };
}
