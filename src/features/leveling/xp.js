// Awards XP for one event: reads the config, applies the source's cooldown, adds the XP.
import { readConfig } from './config.js';
import { levelFromXp } from './curve.js';
import { addXp, claimCooldown } from './store.js';

const COLUMN = { text: 'last_text_at', reaction: 'last_reaction_at', voice: 'last_voice_at' };

/**
 * Returns `{ before, after, levelBefore, levelAfter }`, or null when skipped (cooldown).
 * `ctx.rand` (default Math.random) and `ctx.now` make the roll and the clock testable.
 */
export async function awardXp(ctx, { guild, member, userId, channelId, source, amount }) {
  const column = COLUMN[source];
  if (!column) throw new Error(`unknown XP source: ${source}`);
  const id = userId ?? member?.id;
  const cfg = await readConfig(ctx.db, guild.id);
  const cooldown = source === 'text' ? cfg.cooldownSec : source === 'reaction' ? cfg.reactionCooldownSec : 0;
  if (!(await claimCooldown(ctx.db, guild.id, id, column, cooldown, ctx.now?.() ?? new Date()))) return null;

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
  return {
    before,
    after,
    levelBefore: levelFromXp(before, cfg.curve),
    levelAfter: levelFromXp(after, cfg.curve),
  };
}
