// Leveling message listener. Runs after auto-mod's listener and waits for its verdict.
import { Events } from 'discord.js';
import { safe } from '../logging/send-log.js';
import { awaitOutcome as defaultAwaitOutcome } from '../../core/message-outcome.js';
import { getFeature } from '../../db/settings.js';
import { awardXp as defaultAwardXp } from './xp.js';

/** Builds the event list; tests pass fakes through `deps`. */
export function createEvents(deps = {}) {
  const award = deps.awardXp ?? defaultAwardXp;
  const outcome = deps.awaitOutcome ?? defaultAwaitOutcome;

  const onCreate = safe('levelingMessage', async (ctx, message) => {
    if (message.author?.bot || message.webhookId || message.system || !message.guildId || !message.guild) return;
    if (message.author.id === ctx.client.user?.id) return;
    const guild = message.guild;

    if (!(await getFeature(ctx.db, guild.id, 'leveling')).enabled) return;
    if ((await outcome(message.id)) === 'acted') return;

    await award(ctx, {
      guild,
      member: message.member,
      userId: message.author.id,
      channelId: message.channelId,
      source: 'text',
    });
  });

  return [{ name: Events.MessageCreate, execute: onCreate }];
}

export const events = createEvents();
