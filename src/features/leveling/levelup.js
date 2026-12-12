// The level-up message: where it goes, what it says, and sending it. A failure never reaches the XP award.
import { trySend } from '../../core/send.js';
import { buildVars, extractEmbedRefs, renderPlaceholders } from '../../core/placeholders.js';
import { getLang, t } from '../../i18n/index.js';
import { getEmbed, normalizeEmbedName } from '../embeds/store.js';
import { buildEmbedPayload, fetchGuildSendable } from '../embeds/render.js';
import { readConfig } from './config.js';

const CONTENT_LIMIT = 2000;

/**
 * Builds `{ content?, embeds? }` for a level-up, plus `fallback`, the default text used when the
 * configured text would leave nothing to send. A missing or broken embed only warns.
 */
export async function buildLevelUpMessage(ctx, { guild, member, user, level, xp, text }) {
  const lang = await getLang(ctx.db, guild.id);
  const vars = { ...buildVars({ user, member, guild, lang }), level, xp };
  const render = (raw) => (renderPlaceholders(raw, vars) ?? '').trim().slice(0, CONTENT_LIMIT);
  const fallback = render(t(lang, 'leveling.levelup.default'));

  const { text: rest, names } = extractEmbedRefs(text);
  const payload = {};
  const content = text ? render(rest) : fallback;
  if (content) payload.content = content;

  if (names.length) {
    try {
      const name = normalizeEmbedName(names[0]);
      const spec = name ? await getEmbed(ctx.db, guild.id, name) : null;
      if (!spec) throw new Error('not found');
      Object.assign(payload, await buildEmbedPayload(ctx, guild.id, spec, vars));
    } catch (err) {
      console.warn(`Level-up embed "${names[0]}" unusable in guild ${guild.id}: ${err.message}`);
    }
  }
  if (!payload.content && !payload.embeds) payload.content = fallback;
  return { payload, fallback };
}

/**
 * Posts the level-up message in the configured channel, else (text XP only) where the member was active.
 * `userId` is needed when `member` is null. Returns true when a message was sent. Never throws.
 */
export async function announceLevelUp(ctx, { guild, member, userId, level, xp, channelId, source }) {
  try {
    const cfg = await readConfig(ctx.db, guild.id);
    if (cfg.announceMode === 'off') return false;
    const targetId = cfg.announceChannelId ?? (source === 'text' ? channelId : null);
    const channel = await fetchGuildSendable(ctx.client, guild.id, targetId);
    if (!channel) return false;

    const id = member?.id ?? userId;
    const user = member?.user ?? (await ctx.client.users.fetch(id).catch(() => null));
    if (!user) return false;

    const { payload, fallback } = await buildLevelUpMessage(
      ctx, { guild, member, user, level, xp, text: cfg.announceText });
    const allowedMentions = { parse: [], users: [user.id] };
    if (await trySend(channel, { ...payload, allowedMentions })) return true;
    if (!payload.embeds) return false;
    // Discord may refuse the embed (bad image URL, empty field): retry as text only.
    return Boolean(await trySend(channel, { content: payload.content ?? fallback, allowedMentions }));
  } catch (err) {
    console.warn(`Level-up message failed in guild ${guild.id}: ${err?.message ?? err}`);
    return false;
  }
}
