// Admin subcommands of /leveling message: what the level-up message says and where it goes.
import { ChannelType, MessageFlags } from 'discord.js';
import { guard } from '../../core/guard.js';
import { memberCanPost } from '../../core/permissions.js';
import { ephemeral } from '../../core/replies.js';
import { setFeature } from '../../db/settings.js';
import { t } from '../../i18n/index.js';
import { getEmbed, normalizeEmbedName } from '../embeds/store.js';
import { readConfig } from './config.js';
import { progress } from './curve.js';
import { buildLevelUpMessage } from './levelup.js';
import { getMember } from './store.js';

export const TEXT_MAX = 1500;
const MODES = ['text', 'off'];
// Looser than extractEmbedRefs on purpose, so a mistyped tag is refused or repaired, never posted as text.
const EMBED_TAG = /\{embed:([^}]*)\}/g;

export function messageSubcommands(data) {
  return data.addSubcommandGroup((g) => g.setName('message').setDescription('The message sent on a level up')
    .addSubcommand((s) => s.setName('text').setDescription('Set the text (leave empty for the default)')
      .addStringOption((o) => o.setName('text').setMaxLength(TEXT_MAX)
        .setDescription('Can use {user} {user_name} {server_name} {level} {xp} {embed:name}')))
    .addSubcommand((s) => s.setName('channel').setDescription('Choose where level-up messages go')
      .addChannelOption((o) => o.setName('channel').setDescription('Leave empty to use the chat channel')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
    .addSubcommand((s) => s.setName('mode').setDescription('Turn level-up messages on or off')
      .addStringOption((o) => o.setName('mode').setDescription('text sends them, off sends nothing')
        .addChoices(...MODES.map((m) => ({ name: m, value: m }))).setRequired(true)))
    .addSubcommand((s) => s.setName('test').setDescription('Preview the message, only you see it')));
}

// Replies are ephemeral and never ping.
const answer = (interaction, content) => interaction.reply({ ...ephemeral(content), allowedMentions: { parse: [] } });
const save = (ctx, interaction, config) => setFeature(ctx.db, interaction.guildId, 'leveling', { config });

async function text(interaction, ctx, lang) {
  const given = interaction.options.getString('text');
  if (given === null || given === undefined) {
    await save(ctx, interaction, { announceText: null });
    return answer(interaction, t(lang, 'leveling.message.textReset'));
  }
  const value = given.trim();
  if (!value) return answer(interaction, t(lang, 'leveling.message.empty'));
  if (value.length > TEXT_MAX) return answer(interaction, t(lang, 'leveling.message.tooLong', { max: TEXT_MAX }));
  for (const [, raw] of value.matchAll(EMBED_TAG)) {
    const name = normalizeEmbedName(raw);
    if (!name || !(await getEmbed(ctx.db, interaction.guildId, name))) {
      return answer(interaction, t(lang, 'leveling.message.embedMissing', { name: raw.slice(0, 50) }));
    }
  }
  // extractEmbedRefs allows no spaces, so each tag is saved with the normalized name.
  const announceText = value.replace(EMBED_TAG, (_tag, raw) => `{embed:${normalizeEmbedName(raw)}}`);
  await save(ctx, interaction, { announceText });
  return answer(interaction, t(lang, 'leveling.message.textSaved'));
}

async function channel(interaction, ctx, lang) {
  const chosen = interaction.options.getChannel('channel');
  if (chosen) {
    if (!memberCanPost(chosen, interaction.member)) return answer(interaction, t(lang, 'common.cannotPostThere'));
    if (!memberCanPost(chosen, interaction.guild.members?.me)) {
      return answer(interaction, t(lang, 'leveling.message.botCannotPost', { channel: `<#${chosen.id}>` }));
    }
  }
  await save(ctx, interaction, { announceChannelId: chosen?.id ?? null });
  return answer(interaction, chosen
    ? t(lang, 'leveling.message.channelSet', { channel: `<#${chosen.id}>` })
    : t(lang, 'leveling.message.channelCleared'));
}

async function mode(interaction, ctx, lang) {
  const announceMode = interaction.options.getString('mode');
  await save(ctx, interaction, { announceMode });
  return answer(interaction, t(lang, `leveling.message.mode.${announceMode}`));
}

// Shows the message with the caller's own numbers; nothing is posted to any channel.
async function preview(interaction, ctx) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { announceText, curve } = await readConfig(ctx.db, interaction.guildId);
  const xp = (await getMember(ctx.db, interaction.guildId, interaction.user.id))?.xp ?? 0;
  const { payload } = await buildLevelUpMessage(ctx, {
    guild: interaction.guild,
    member: interaction.member,
    user: interaction.user,
    level: Math.max(progress(xp, curve).level, 1),
    xp,
    text: announceText,
  });
  return interaction.editReply({ ...payload, allowedMentions: { parse: [] } });
}

const HANDLERS = { text, channel, mode, test: preview };

export async function executeMessage(interaction, ctx) {
  // Setup works while the feature is off.
  const lang = await guard(interaction, ctx, 'leveling', { requireEnabled: false });
  if (!lang) return;
  return HANDLERS[interaction.options.getSubcommand()]?.(interaction, ctx, lang);
}
