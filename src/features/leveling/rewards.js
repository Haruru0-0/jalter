// Reward roles: works out which reward roles a member should hold at a level and applies the difference.
// Only roles listed in leveling_rewards are ever added or removed, each one through the same safety rule
// as reaction roles (not managed, below the bot, no staff permissions) plus the bot's Manage Roles.
import { serialize } from '../../core/auto-channel.js';
import { getLang, t } from '../../i18n/index.js';
import { sendLog } from '../logging/send-log.js';
import { roleStillGivable } from '../reactionroles/setup.js';
import { readConfig } from './config.js';
import { levelFromXp } from './curve.js';
import { getFeature } from '../../db/settings.js';
import { getXp, listRewards, membersPage } from './store.js';

const REASON = 'Leveling reward';
const HOUR_MS = 60 * 60 * 1000;
export const SYNC_DELAY_MS = 500;
const PAGE = 100;

/**
 * Role ids the member should hold at `level`: stack = every reward reached, replace = only the highest
 * reached. Pure; a role listed at several levels appears once.
 */
export function rewardsFor(level, rewards, mode) {
  const reached = rewards.filter((r) => r.level <= level).sort((a, b) => a.level - b.level);
  if (!reached.length) return [];
  if (mode === 'replace') return [reached.at(-1).roleId];
  return [...new Set(reached.map((r) => r.roleId))];
}

async function defaultLog(ctx, guild, roleIds) {
  const lang = await getLang(ctx.db, guild.id);
  const roles = roleIds.map((id) => `<@&${id}>`).join(', ');
  await sendLog(ctx, guild.id, 'modAction', { description: t(lang, 'leveling.rewards.log.skipped', { roles }) });
}

/** At most one mod-log line per guild per `everyMs` about reward roles that could not be applied. Never throws. */
export function createRewardAlert({ now = Date.now, log = defaultLog, everyMs = HOUR_MS } = {}) {
  const last = new Map();
  return async function alert(ctx, guild, roleIds) {
    try {
      const at = now();
      const prev = last.get(guild.id);
      if (prev !== undefined && at - prev < everyMs) return;
      last.set(guild.id, at);
      await log(ctx, guild, roleIds);
    } catch (err) {
      console.warn(`leveling reward alert failed: ${err?.message ?? err}`);
    }
  };
}

const rewardAlert = createRewardAlert();

// Unknown permissions (no has()) are not treated as missing: the role call itself would then fail and be skipped.
function botCanManageRoles(guild) {
  const perms = guild.members?.me?.permissions;
  return typeof perms?.has !== 'function' || perms.has('ManageRoles') === true;
}

async function change(member, verb, roleId) {
  try {
    await member.roles[verb](roleId, REASON);
    return true;
  } catch (err) {
    console.warn(`Leveling reward ${verb} failed: ${err?.message ?? err}`);
    return false;
  }
}

// Runs inside the member lock: the rewards, the mode, the curve and the XP are all read here, so the
// last sync to run always applies the current state, never a level computed before an earlier sync.
async function apply(ctx, guild, userId, deps) {
  const result = { added: [], removed: [], skipped: [] };
  const rewards = await listRewards(ctx.db, guild.id);
  if (!rewards.length) return result;
  const { rewardMode: mode, curve } = await readConfig(ctx.db, guild.id);
  const level = levelFromXp(await getXp(ctx.db, guild.id, userId), curve);
  const fresh = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
  if (!fresh) return result;

  const want = new Set(rewardsFor(level, rewards, mode));
  const held = fresh.roles.cache;
  const toAdd = [...want].filter((id) => !held.has(id));
  const toRemove = [...new Set(rewards.map((r) => r.roleId))].filter((id) => !want.has(id) && held.has(id));
  const canManage = botCanManageRoles(guild);
  const safe = (id) => canManage && roleStillGivable(guild, guild.roles.cache.get(id));

  for (const id of toAdd) {
    if (safe(id) && (await change(fresh, 'add', id))) result.added.push(id);
    else result.skipped.push(id);
  }
  for (const id of toRemove) {
    if (safe(id) && (await change(fresh, 'remove', id))) result.removed.push(id);
    else result.skipped.push(id);
  }
  if (result.skipped.length) await (deps.alert ?? rewardAlert)(ctx, guild, result.skipped);
  return result;
}

/**
 * Brings one member's reward roles in line with the level of their saved XP (read inside the lock).
 * Fetches the member fresh, one role call per role, one sync at a time per member. Roles that fail the
 * safety check or whose call throws go to `skipped` (with a throttled mod-log line). Never throws.
 * `deps.alert` replaces the hourly mod-log alert (tests).
 */
export async function syncRewardRoles(ctx, guild, member, deps = {}) {
  const userId = member?.id;
  if (!userId) return { added: [], removed: [], skipped: [] };
  return serialize(`leveling-rewards:${guild.id}:${userId}`, async () => {
    try {
      return await apply(ctx, guild, userId, deps);
    } catch (err) {
      console.warn(`Leveling reward sync failed: ${err?.message ?? err}`);
      return { added: [], removed: [], skipped: [] };
    }
  });
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const emptyTotals = () => ({ members: 0, added: 0, removed: 0, skipped: 0 });

// One paced member of a bulk run.
async function syncNext(ctx, guild, userId, totals, { delayMs, sleep, alert }) {
  if (totals.members > 0) await sleep(delayMs);
  totals.members += 1;
  const r = await syncRewardRoles(ctx, guild, { id: userId }, { alert });
  totals.added += r.added.length;
  totals.removed += r.removed.length;
  totals.skipped += r.skipped.length;
}

/**
 * Syncs the given members one at a time with `delayMs` between them: for members whose rows are gone
 * (reset), which syncAll cannot see. Returns `{ members, added, removed, skipped }` counts.
 */
export async function syncMembers(ctx, guild, userIds, { delayMs = SYNC_DELAY_MS, sleep = pause, alert } = {}) {
  const totals = emptyTotals();
  for (const userId of userIds) await syncNext(ctx, guild, userId, totals, { delayMs, sleep, alert });
  return totals;
}

const running = new Set();

/** True while syncAll runs for the guild. */
export const syncRunning = (guildId) => running.has(guildId);

/**
 * Re-applies reward roles to every member with a leveling row, one member at a time with `delayMs`
 * between members. Each member's sync reads the rewards, mode and XP afresh, so changes made during the
 * run apply to the members still to come. Stops (checked once per page) when the feature is turned off.
 * Returns `{ members, added, removed, skipped }` counts, or null when a sync is already running here.
 */
export async function syncAll(ctx, guild, { delayMs = SYNC_DELAY_MS, sleep = pause, alert } = {}) {
  if (running.has(guild.id)) return null;
  running.add(guild.id);
  const totals = emptyTotals();
  try {
    let after = '';
    for (;;) {
      if (!(await getFeature(ctx.db, guild.id, 'leveling')).enabled) break;
      const page = await membersPage(ctx.db, guild.id, after, PAGE);
      for (const { userId } of page) await syncNext(ctx, guild, userId, totals, { delayMs, sleep, alert });
      if (page.length < PAGE) break;
      after = page.at(-1).userId;
    }
    return totals;
  } finally {
    running.delete(guild.id);
  }
}
