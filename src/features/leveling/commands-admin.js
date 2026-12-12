// Admin subcommands of /leveling: reward roles, manual XP and reset.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { guard } from '../../core/guard.js';
import { ephemeral } from '../../core/replies.js';
import { setFeature } from '../../db/settings.js';
import { t } from '../../i18n/index.js';
import { checkRoleForSetup, roleStillGivable } from '../reactionroles/setup.js';
import { logLeveling } from './log.js';
import {
  listRewards, setReward, removeReward, countMembers, addXp, setXp, getXp, resetMember, resetGuild,
} from './store.js';
import { syncAll, syncMembers, syncRewardRoles, syncRunning } from './rewards.js';

const MIN_LEVEL = 1;
const MAX_LEVEL = 1000;
const MAX_REWARDS = 25;
const MODES = ['stack', 'replace'];
const MAX_AMOUNT = 1_000_000;
const MAX_SET = 10_000_000;
const CONFIRM_TTL_MS = 120_000;

const levelOption = (o) => o.setName('level').setDescription('Level (1-1000)')
  .setMinValue(MIN_LEVEL).setMaxValue(MAX_LEVEL).setRequired(true);

export function rewardsSubcommands(data) {
  return data.addSubcommandGroup((g) => g.setName('rewards').setDescription('Roles given when members reach a level')
    .addSubcommand((s) => s.setName('add').setDescription('Give a role at a level')
      .addIntegerOption(levelOption)
      .addRoleOption((o) => o.setName('role').setDescription('Role to give').setRequired(true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Remove the reward of a level')
      .addIntegerOption(levelOption))
    .addSubcommand((s) => s.setName('list').setDescription('Show the reward roles'))
    .addSubcommand((s) => s.setName('mode').setDescription('Keep old reward roles, or only the highest')
      .addStringOption((o) => o.setName('mode').setDescription('stack keeps all, replace keeps the highest')
        .addChoices(...MODES.map((m) => ({ name: m, value: m }))).setRequired(true)))
    .addSubcommand((s) => s.setName('sync').setDescription('Re-apply the reward roles to every member')));
}

// Replies are ephemeral and never ping the roles they name.
const answer = (interaction, content) => interaction.reply({ ...ephemeral(content), allowedMentions: { parse: [] } });

async function add(interaction, ctx, lang) {
  const level = interaction.options.getInteger('level');
  if (level < MIN_LEVEL || level > MAX_LEVEL) {
    return answer(interaction, t(lang, 'leveling.rewards.levelRange', { min: MIN_LEVEL, max: MAX_LEVEL }));
  }
  const role = interaction.options.getRole('role');
  const verdict = checkRoleForSetup(interaction.guild, interaction.member, role);
  if (verdict !== 'ok') return answer(interaction, t(lang, `leveling.rewards.role.${verdict}`));
  const rewards = await listRewards(ctx.db, interaction.guildId);
  // Replacing the role of a level adds no pair, so it is allowed when the list is full.
  if (rewards.length >= MAX_REWARDS && !rewards.some((r) => r.level === level)) {
    return answer(interaction, t(lang, 'leveling.rewards.full', { limit: MAX_REWARDS }));
  }
  await setReward(ctx.db, interaction.guildId, level, role.id);
  return answer(interaction, t(lang, 'leveling.rewards.added', { level, role: `<@&${role.id}>` }));
}

async function remove(interaction, ctx, lang) {
  const level = interaction.options.getInteger('level');
  const removed = await removeReward(ctx.db, interaction.guildId, level);
  return answer(interaction, t(lang, removed ? 'leveling.rewards.removed' : 'leveling.rewards.missing', { level }));
}

async function list(interaction, ctx, lang) {
  const rewards = await listRewards(ctx.db, interaction.guildId);
  if (!rewards.length) return answer(interaction, t(lang, 'leveling.rewards.none'));
  // At most 25 short lines, well under the message limit.
  const lines = rewards.map(({ level, roleId }) => {
    const givable = roleStillGivable(interaction.guild, interaction.guild.roles.cache.get(roleId));
    return t(lang, givable ? 'leveling.rewards.line' : 'leveling.rewards.unusable', { level, role: `<@&${roleId}>` });
  });
  return answer(interaction, lines.join('\n'));
}

async function mode(interaction, ctx, lang) {
  const rewardMode = interaction.options.getString('mode');
  await setFeature(ctx.db, interaction.guildId, 'leveling', { config: { rewardMode } });
  return answer(interaction, t(lang, `leveling.rewards.mode.${rewardMode}`));
}

// Replies at once (the run can outlast the interaction token), then edits in the totals when it can.
async function sync(interaction, ctx, lang) {
  const guildId = interaction.guildId;
  if (!(await listRewards(ctx.db, guildId)).length) return answer(interaction, t(lang, 'leveling.rewards.none'));
  if (syncRunning(guildId)) return answer(interaction, t(lang, 'leveling.rewards.sync.busy'));
  const count = await countMembers(ctx.db, guildId);
  await answer(interaction, t(lang, 'leveling.rewards.sync.started', { count }));
  const totals = await syncAll(ctx, interaction.guild);
  const content = totals
    ? t(lang, 'leveling.rewards.sync.done', { count: totals.members, ...totals })
    : t(lang, 'leveling.rewards.sync.busy');
  await interaction.editReply({ content, allowedMentions: { parse: [] } })
    .catch((err) => console.warn(`Leveling sync reply failed: ${err?.message ?? err}`));
}

const HANDLERS = { add, remove, list, mode, sync };

export async function executeRewards(interaction, ctx) {
  const sub = interaction.options.getSubcommand();
  // Setup works while the feature is off; a sync that hands out roles does not.
  const lang = await guard(interaction, ctx, 'leveling', { requireEnabled: sub === 'sync' });
  if (!lang) return;
  return HANDLERS[interaction.options.getSubcommand()]?.(interaction, ctx, lang);
}

const XP_SUBCOMMANDS = [
  ['give', 'Give XP to a member', 1, MAX_AMOUNT, 'XP to add (1-1000000)'],
  ['remove', 'Take XP from a member', 1, MAX_AMOUNT, 'XP to take (1-1000000)'],
  ['set', 'Set the XP of a member', 0, MAX_SET, 'New XP (0-10000000)'],
];

export function xpSubcommands(data) {
  return data.addSubcommandGroup((g) => {
    g.setName('xp').setDescription('Change the XP of a member');
    for (const [name, description, min, max, amount] of XP_SUBCOMMANDS) {
      g.addSubcommand((s) => s.setName(name).setDescription(description)
        .addUserOption((o) => o.setName('member').setDescription('Member').setRequired(true))
        .addIntegerOption((o) => o.setName('amount').setDescription(amount)
          .setMinValue(min).setMaxValue(max).setRequired(true)));
    }
    return g;
  });
}

export function resetSubcommand(data) {
  return data.addSubcommand((s) => s.setName('reset').setDescription('Reset the XP of one member, or of everyone')
    .addUserOption((o) => o.setName('member').setDescription('Leave empty to reset everyone')));
}

// The XP is already saved when this runs: a lost reply must not stop the log line or the role sync.
async function afterChange(interaction, ctx, lang, userId, content, log) {
  await answer(interaction, content)
    .catch((err) => console.warn(`Leveling XP reply failed: ${err?.message ?? err}`));
  await logLeveling(ctx, interaction.guild, lang, { actorId: interaction.user.id, targetId: userId, ...log });
  // syncRewardRoles never throws.
  await syncRewardRoles(ctx, interaction.guild, { id: userId });
}

// Manual XP: no multiplier and no level-up message.
export async function executeXp(interaction, ctx) {
  const lang = await guard(interaction, ctx, 'leveling');
  if (!lang) return;
  const sub = interaction.options.getSubcommand();
  const { id: userId, bot } = interaction.options.getUser('member');
  if (bot) return answer(interaction, t(lang, 'leveling.xp.bot'));
  const amount = interaction.options.getInteger('amount');
  const { guildId } = interaction;
  let before;
  let after;
  if (sub === 'set') {
    before = await getXp(ctx.db, guildId, userId);
    await setXp(ctx.db, guildId, userId, amount);
    after = amount;
  } else {
    ({ before, after } = await addXp(ctx.db, guildId, userId, sub === 'remove' ? -amount : amount));
  }
  const key = { give: 'given', remove: 'removed', set: 'set' }[sub];
  const content = t(lang, `leveling.xp.${key}`, { user: `<@${userId}>`, amount, xp: after });
  await afterChange(interaction, ctx, lang, userId, content, {
    action: `xp ${sub}`, detail: t(lang, 'leveling.log.xp', { before, after }),
  });
}

export async function executeReset(interaction, ctx) {
  const lang = await guard(interaction, ctx, 'leveling');
  if (!lang) return;
  const user = interaction.options.getUser('member');
  if (user) {
    const before = await getXp(ctx.db, interaction.guildId, user.id);
    await resetMember(ctx.db, interaction.guildId, user.id);
    const content = t(lang, 'leveling.reset.member', { user: `<@${user.id}>` });
    return afterChange(interaction, ctx, lang, user.id, content, {
      action: 'reset', detail: t(lang, 'leveling.log.xp', { before, after: 0 }),
    });
  }
  const suffix = `${interaction.user.id}:${Date.now()}`;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`leveling:ok:${suffix}`)
      .setLabel(t(lang, 'leveling.reset.confirm')).setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`leveling:no:${suffix}`)
      .setLabel(t(lang, 'leveling.reset.cancel')).setStyle(ButtonStyle.Secondary),
  );
  return interaction.reply(ephemeral({ content: t(lang, 'leveling.reset.warning'), components: [row] }));
}

// Confirmations already pressed (Confirm or Cancel), so each one acts once.
const consumed = new Set();

/** The Confirm and Cancel buttons of `/leveling reset`: `leveling:ok|no:<runner>:<createdAt>`. */
export async function handleResetButton(interaction, ctx) {
  const [, action, userId, createdRaw] = interaction.customId.split(':');
  if (!interaction.isButton?.() || !['ok', 'no'].includes(action)) return;
  const lang = await guard(interaction, ctx, 'leveling');
  if (!lang) return;
  if (interaction.user.id !== userId) {
    await interaction.reply(ephemeral(t(lang, 'leveling.reset.not_yours')));
    return;
  }
  const { guild, guildId } = interaction;
  const key = `${guildId}:${userId}:${createdRaw}`;
  // No await between the check and the add: two presses cannot both pass.
  if (consumed.has(key)) return interaction.deferUpdate();
  consumed.add(key);
  setTimeout(() => consumed.delete(key), CONFIRM_TTL_MS + 5000).unref?.();
  const close = (content) => interaction.update({ content, components: [] });
  if (action === 'no') return close(t(lang, 'leveling.reset.cancelled'));
  const age = Date.now() - Number(createdRaw);
  if (!(age <= CONFIRM_TTL_MS)) return close(t(lang, 'leveling.reset.expired'));

  let ids;
  try {
    ids = await resetGuild(ctx.db, guildId);
  } catch (err) {
    consumed.delete(key); // nothing was reset: the buttons stay usable
    throw err;
  }
  const done = t(lang, 'leveling.reset.done', { count: ids.length });
  // Reply first: the paced role sync can far outlast the 3 seconds Discord allows.
  await close(done).catch((err) => console.warn(`Leveling reset reply failed: ${err?.message ?? err}`));
  await logLeveling(ctx, guild, lang, {
    action: 'reset all', actorId: userId, detail: t(lang, 'leveling.log.all', { count: ids.length }),
  });
  // Removes the reward roles now; /leveling rewards sync can repair any that fail.
  if (!(await listRewards(ctx.db, guildId)).length) return;
  const totals = await syncMembers(ctx, guild, ids);
  const content = `${done}\n${t(lang, 'leveling.rewards.sync.done', { count: totals.members, ...totals })}`;
  // The interaction token may have expired on a long run.
  await interaction.editReply({ content, components: [] })
    .catch((err) => console.warn(`Leveling reset reply failed: ${err?.message ?? err}`));
}
