// Admin subcommands of /leveling: the reward roles given at a level.
import { guard } from '../../core/guard.js';
import { ephemeral } from '../../core/replies.js';
import { setFeature } from '../../db/settings.js';
import { t } from '../../i18n/index.js';
import { checkRoleForSetup, roleStillGivable } from '../reactionroles/setup.js';
import { listRewards, setReward, removeReward } from './store.js';

const MIN_LEVEL = 1;
const MAX_LEVEL = 1000;
const MAX_REWARDS = 25;
const MODES = ['stack', 'replace'];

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
        .addChoices(...MODES.map((m) => ({ name: m, value: m }))).setRequired(true))));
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

const HANDLERS = { add, remove, list, mode };

export async function executeRewards(interaction, ctx) {
  const lang = await guard(interaction, ctx, 'leveling', { requireEnabled: false });
  if (!lang) return;
  return HANDLERS[interaction.options.getSubcommand()]?.(interaction, ctx, lang);
}
