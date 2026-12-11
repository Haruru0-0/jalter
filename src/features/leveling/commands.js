import { SlashCommandBuilder } from 'discord.js';
import { guard } from '../../core/guard.js';
import { handleToggle, toggleSubcommands } from '../../core/toggle.js';
import { ephemeral } from '../../core/replies.js';
import { getFeature } from '../../db/settings.js';
import { t } from '../../i18n/index.js';

export function buildData() {
  const data = new SlashCommandBuilder()
    .setName('leveling')
    .setDescription('Earn XP and levels by chatting');
  toggleSubcommands(data);
  return data.addSubcommand((s) => s.setName('status').setDescription('Show the leveling settings'));
}

async function executeStatus(interaction, ctx) {
  const lang = await guard(interaction, ctx, 'leveling', { requireEnabled: false });
  if (!lang) return;
  const { enabled } = await getFeature(ctx.db, interaction.guildId, 'leveling');
  return interaction.reply(ephemeral(t(lang, 'leveling.status', { value: t(lang, enabled ? 'common.on' : 'common.off') })));
}

export function createLevelingCommand() {
  return {
    data: buildData(),
    async execute(interaction, ctx) {
      const sub = interaction.options.getSubcommand();
      if (sub === 'enable' || sub === 'disable') return handleToggle(interaction, ctx, 'leveling');
      if (sub === 'status') return executeStatus(interaction, ctx);
    },
  };
}
