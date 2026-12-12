import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { guard } from '../../core/guard.js';
import { handleToggle, toggleSubcommands } from '../../core/toggle.js';
import { ephemeral } from '../../core/replies.js';
import { getFeature, setFeature } from '../../db/settings.js';
import { t } from '../../i18n/index.js';
import { CURVES, progress } from './curve.js';
import { getMember, topMembers, countRanked } from './store.js';
import { readConfig, checkConfig, RANGES } from './config.js';
import {
  rewardsSubcommands, executeRewards, xpSubcommands, executeXp, resetSubcommand, executeReset, handleResetButton,
} from './commands-admin.js';
import { messageSubcommands, executeMessage } from './commands-message.js';

// The option that carries each setting, and the config key it is saved under.
const INTS = [
  ['min_xp', 'minXp'], ['max_xp', 'maxXp'], ['cooldown', 'cooldownSec'],
  ['voice_xp', 'voiceXp'], ['voice_min_members', 'voiceMinMembers'],
  ['reaction_xp', 'reactionXp'], ['reaction_cooldown', 'reactionCooldownSec'],
];
const BOOLS = [['voice', 'voiceEnabled'], ['reactions', 'reactionEnabled']];

const intOption = (name, key, description) => (o) => o.setName(name).setDescription(description)
  .setMinValue(RANGES[key][0]).setMaxValue(RANGES[key][1]);

export function buildData() {
  const data = new SlashCommandBuilder()
    .setName('leveling')
    .setDescription('Earn XP and levels by chatting');
  toggleSubcommands(data);
  rewardsSubcommands(data);
  messageSubcommands(data);
  xpSubcommands(data);
  resetSubcommand(data);
  return data
    .addSubcommand((s) => s.setName('config').setDescription('Change the leveling settings')
      .addStringOption((o) => o.setName('curve').setDescription('How fast levels get harder')
        .addChoices(...CURVES.map((c) => ({ name: c, value: c }))))
      .addIntegerOption(intOption('min_xp', 'minXp', 'Minimum XP per message (1-1000)'))
      .addIntegerOption(intOption('max_xp', 'maxXp', 'Maximum XP per message (1-1000)'))
      .addIntegerOption(intOption('cooldown', 'cooldownSec', 'Seconds between XP gains (5-3600)'))
      .addBooleanOption((o) => o.setName('voice').setDescription('Give XP for time in voice channels'))
      .addIntegerOption(intOption('voice_xp', 'voiceXp', 'XP per minute in voice (1-500)'))
      .addIntegerOption(intOption('voice_min_members', 'voiceMinMembers', 'Members needed in the channel (1-20)'))
      .addBooleanOption((o) => o.setName('reactions').setDescription('Give XP for reactions'))
      .addIntegerOption(intOption('reaction_xp', 'reactionXp', 'XP per reaction (1-500)'))
      .addIntegerOption(intOption('reaction_cooldown', 'reactionCooldownSec', 'Seconds between reaction XP (5-3600)')))
    .addSubcommand((s) => s.setName('status').setDescription('Show the leveling settings'));
}

async function executeConfig(interaction, ctx) {
  const lang = await guard(interaction, ctx, 'leveling', { requireEnabled: false });
  if (!lang) return;
  const patch = {};
  const curve = interaction.options.getString('curve');
  if (curve !== null && curve !== undefined) patch.curve = curve;
  for (const [option, key] of INTS) {
    const v = interaction.options.getInteger(option);
    if (v !== null && v !== undefined) patch[key] = v;
  }
  for (const [option, key] of BOOLS) {
    const v = interaction.options.getBoolean(option);
    if (v !== null && v !== undefined) patch[key] = v;
  }

  const current = await readConfig(ctx.db, interaction.guildId);
  const check = checkConfig(patch, current);
  if (!check.ok) {
    const vars = check.reason === 'range'
      ? { name: t(lang, `leveling.config.name.${check.key}`), min: RANGES[check.key][0], max: RANGES[check.key][1] }
      : {};
    return interaction.reply(ephemeral(t(lang, `leveling.config.${check.reason}`, vars)));
  }
  // Only the given keys are written: setFeature merges.
  await setFeature(ctx.db, interaction.guildId, 'leveling', { config: check.patch });
  return interaction.reply(ephemeral(t(lang, 'leveling.config.saved')));
}

async function executeStatus(interaction, ctx) {
  const lang = await guard(interaction, ctx, 'leveling', { requireEnabled: false });
  if (!lang) return;
  const { enabled } = await getFeature(ctx.db, interaction.guildId, 'leveling');
  const cfg = await readConfig(ctx.db, interaction.guildId);
  const onOff = (v) => t(lang, v ? 'common.on' : 'common.off');
  const lines = [
    t(lang, 'leveling.status', { value: onOff(enabled) }),
    t(lang, 'leveling.status.config', { curve: cfg.curve, min: cfg.minXp, max: cfg.maxXp, cooldown: cfg.cooldownSec }),
    t(lang, 'leveling.status.voice', { value: onOff(cfg.voiceEnabled), xp: cfg.voiceXp, members: cfg.voiceMinMembers }),
    t(lang, 'leveling.status.reactions',
      { value: onOff(cfg.reactionEnabled), xp: cfg.reactionXp, cooldown: cfg.reactionCooldownSec }),
  ];
  return interaction.reply(ephemeral(lines.join('\n')));
}

export function createLevelingCommand() {
  return {
    data: buildData(),
    async execute(interaction, ctx) {
      const group = interaction.options.getSubcommandGroup?.(false);
      if (group === 'rewards') return executeRewards(interaction, ctx);
      if (group === 'message') return executeMessage(interaction, ctx);
      if (group === 'xp') return executeXp(interaction, ctx);
      const sub = interaction.options.getSubcommand();
      if (sub === 'enable' || sub === 'disable') return handleToggle(interaction, ctx, 'leveling');
      if (sub === 'config') return executeConfig(interaction, ctx);
      if (sub === 'status') return executeStatus(interaction, ctx);
      if (sub === 'reset') return executeReset(interaction, ctx);
    },
    components: { prefix: 'leveling', handle: handleResetButton },
  };
}

const PAGE_SIZE = 10;
const NO_PINGS = { parse: [] };

export function rankEmbed(lang, { user, level, into, needed, xp, rank }) {
  const field = (key, value) => ({ name: t(lang, `leveling.rank.${key}`), value: String(value), inline: true });
  return new EmbedBuilder()
    .setTitle(user.username)
    .setThumbnail(user.displayAvatarURL())
    .addFields(
      field('level', level),
      field('rank', rank ? `#${rank}` : '-'),
      field('xp', xp),
      field('progress', `${into} / ${needed}`),
    );
}

/** `rows`: [{ userId, xp, position, level }] of one page. Mentions sit in an embed, so nobody is pinged. */
export function leaderboardEmbed(lang, rows, page, pages) {
  const description = rows
    .map((r) => t(lang, 'leveling.board.line', { position: r.position, user: `<@${r.userId}>`, level: r.level, xp: r.xp }))
    .join('\n');
  return new EmbedBuilder()
    .setTitle(t(lang, 'leveling.board.title'))
    .setDescription(description)
    .setFooter({ text: t(lang, 'leveling.board.footer', { page, pages }) });
}

export function createRankCommand() {
  return {
    data: new SlashCommandBuilder().setName('rank').setDescription('Show your level and XP')
      .addUserOption((o) => o.setName('member').setDescription('Member (defaults to you)')),
    async execute(interaction, ctx) {
      const lang = await guard(interaction, ctx, 'leveling', { requireManager: false });
      if (!lang) return;
      const user = interaction.options.getUser('member') ?? interaction.user;
      const [row, cfg] = await Promise.all([
        getMember(ctx.db, interaction.guildId, user.id),
        readConfig(ctx.db, interaction.guildId),
      ]);
      const xp = row?.xp ?? 0;
      const embed = rankEmbed(lang, { user, ...progress(xp, cfg.curve), xp, rank: xp > 0 ? row.rank : null });
      return interaction.reply({ embeds: [embed], allowedMentions: NO_PINGS });
    },
  };
}

export function createLeaderboardCommand() {
  return {
    data: new SlashCommandBuilder().setName('leaderboard').setDescription('Show the top members by XP')
      .addIntegerOption((o) => o.setName('page').setDescription('Page number').setMinValue(1)),
    async execute(interaction, ctx) {
      const lang = await guard(interaction, ctx, 'leveling', { requireManager: false });
      if (!lang) return;
      const total = await countRanked(ctx.db, interaction.guildId);
      if (total === 0) {
        return interaction.reply({ content: t(lang, 'leveling.board.empty'), allowedMentions: NO_PINGS });
      }
      const pages = Math.ceil(total / PAGE_SIZE);
      const page = Math.min(Math.max(interaction.options.getInteger('page') ?? 1, 1), pages);
      const offset = (page - 1) * PAGE_SIZE;
      const [members, cfg] = await Promise.all([
        topMembers(ctx.db, interaction.guildId, PAGE_SIZE, offset),
        readConfig(ctx.db, interaction.guildId),
      ]);
      const rows = members.map((m, i) => ({ ...m, position: offset + i + 1, level: progress(m.xp, cfg.curve).level }));
      return interaction.reply({ embeds: [leaderboardEmbed(lang, rows, page, pages)], allowedMentions: NO_PINGS });
    },
  };
}
