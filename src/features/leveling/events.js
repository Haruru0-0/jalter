// Leveling listeners: message XP (runs after auto-mod's listener and waits for its verdict), reward roles
// given back on rejoin, and cleanup when a role is deleted.
import { Events } from 'discord.js';
import { safe } from '../logging/send-log.js';
import { awaitOutcome as defaultAwaitOutcome } from '../../core/message-outcome.js';
import { getFeature } from '../../db/settings.js';
import { awardXp as defaultAwardXp } from './xp.js';
import { syncRewardRoles } from './rewards.js';
import { getXp, removeRoleReferences } from './store.js';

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

  // A reset keeps a 0-XP row, so "has XP" is xp > 0 rather than the row existing.
  const onMemberAdd = safe('levelingMemberAdd', async (ctx, member) => {
    const guild = member.guild;
    if (!guild || member.user?.bot) return;
    if (!(await getFeature(ctx.db, guild.id, 'leveling')).enabled) return;
    if ((await getXp(ctx.db, guild.id, member.id)) <= 0) return;
    await syncRewardRoles(ctx, guild, member);
  });

  // Runs with the feature off too: a deleted role must not linger in the saved settings.
  const onRoleDelete = safe('levelingRoleDelete', async (ctx, role) => {
    await removeRoleReferences(ctx.db, role.guild.id, role.id);
  });

  return [
    { name: Events.MessageCreate, execute: onCreate },
    { name: Events.GuildMemberAdd, execute: onMemberAdd },
    { name: Events.GuildRoleDelete, execute: onRoleDelete },
  ];
}

export const events = createEvents();
