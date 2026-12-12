import { sendLog } from '../logging/send-log.js';
import { t } from '../../i18n/index.js';

/**
 * One `mod` log line for a staff XP change. `targetId` is left out for a server-wide action.
 * Never throws.
 */
export async function logLeveling(ctx, guild, lang, { action, actorId, targetId, detail }, deps = {}) {
  try {
    const send = deps.sendLog ?? sendLog;
    const fields = [{ name: t(lang, 'leveling.log.moderator'), value: `<@${actorId}>`, inline: true }];
    if (targetId) fields.push({ name: t(lang, 'leveling.log.member'), value: `<@${targetId}>`, inline: true });
    if (detail) fields.push({ name: '​', value: String(detail) });
    await send(ctx, guild.id, 'modAction', { title: t(lang, 'leveling.log.title', { action }), fields });
  } catch (err) {
    console.warn(`Could not write leveling log: ${err?.message ?? err}`);
  }
}
