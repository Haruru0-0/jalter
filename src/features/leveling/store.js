// All SQL of the leveling feature's member and reward tables.
const COOLDOWN_COLUMNS = new Set(['last_text_at', 'last_reaction_at', 'last_voice_at']);

/**
 * Adds `delta` XP (clamped at 0) atomically and returns the exact `before`/`after` of this call.
 * The row is ensured first; the UPDATE then locks it through the FROM subquery, so concurrent
 * calls serialise and each sees the value the previous one left.
 */
export async function addXp(db, guildId, userId, rawDelta) {
  const delta = Math.round(rawDelta);
  // Should the row vanish between the two statements: retry once, then give up.
  for (let attempt = 0; attempt < 2; attempt++) {
    await db.query(
      `INSERT INTO leveling_members (guild_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [guildId, userId],
    );
    const { rows } = await db.query(
      `UPDATE leveling_members m
          SET xp = GREATEST(0, o.xp + $3::bigint)
         FROM (SELECT guild_id, user_id, xp FROM leveling_members
                WHERE guild_id = $1 AND user_id = $2 FOR UPDATE) o
        WHERE m.guild_id = o.guild_id AND m.user_id = o.user_id
        RETURNING o.xp AS before, m.xp AS after`,
      [guildId, userId, delta],
    );
    if (rows[0]) return { before: Number(rows[0].before), after: Number(rows[0].after) };
  }
  return { before: 0, after: 0 };
}

export async function setXp(db, guildId, userId, xp) {
  await db.query(
    `INSERT INTO leveling_members (guild_id, user_id, xp) VALUES ($1, $2, GREATEST(0, $3::bigint))
     ON CONFLICT (guild_id, user_id) DO UPDATE SET xp = EXCLUDED.xp`,
    [guildId, userId, Math.round(xp)],
  );
}

/** `{ xp, rank }` (rank = 1 + members with more XP) or null when the user has no row. */
export async function getMember(db, guildId, userId) {
  const { rows } = await db.query(
    `SELECT xp, 1 + (SELECT COUNT(*) FROM leveling_members o
                      WHERE o.guild_id = m.guild_id AND o.xp > m.xp) AS rank
       FROM leveling_members m WHERE guild_id = $1 AND user_id = $2`,
    [guildId, userId],
  );
  return rows[0] ? { xp: Number(rows[0].xp), rank: Number(rows[0].rank) } : null;
}

/** Members with XP, highest first: rows left at 0 (by a reset) are not ranked. */
export async function topMembers(db, guildId, limit, offset = 0) {
  const { rows } = await db.query(
    `SELECT user_id, xp FROM leveling_members WHERE guild_id = $1 AND xp > 0
      ORDER BY xp DESC, user_id LIMIT $2 OFFSET $3`,
    [guildId, limit, offset],
  );
  return rows.map((r) => ({ userId: r.user_id, xp: Number(r.xp) }));
}

/** How many members `topMembers` can list. */
export async function countRanked(db, guildId) {
  const { rows } = await db.query(
    'SELECT COUNT(*) AS n FROM leveling_members WHERE guild_id = $1 AND xp > 0',
    [guildId],
  );
  return Number(rows[0].n);
}

/** Every member row, 0 XP included: the members a reward sync walks. */
export async function countMembers(db, guildId) {
  const { rows } = await db.query(
    'SELECT COUNT(*) AS n FROM leveling_members WHERE guild_id = $1',
    [guildId],
  );
  return Number(rows[0].n);
}

/** The member's XP, 0 when they have no row. */
export async function getXp(db, guildId, userId) {
  const { rows } = await db.query(
    'SELECT xp FROM leveling_members WHERE guild_id = $1 AND user_id = $2',
    [guildId, userId],
  );
  return rows[0] ? Number(rows[0].xp) : 0;
}

/** One page of `[{ userId, xp }]` ordered by user id, after `afterUserId` (keyset paging, stable while XP changes). */
export async function membersPage(db, guildId, afterUserId, limit) {
  const { rows } = await db.query(
    `SELECT user_id, xp FROM leveling_members WHERE guild_id = $1 AND user_id > $2
      ORDER BY user_id LIMIT $3`,
    [guildId, afterUserId ?? '', limit],
  );
  return rows.map((r) => ({ userId: r.user_id, xp: Number(r.xp) }));
}

// A reset keeps the rows: `/leveling rewards sync` walks them, so a failed role removal can be repaired.
export async function resetMember(db, guildId, userId) {
  await db.query('UPDATE leveling_members SET xp = 0 WHERE guild_id = $1 AND user_id = $2', [guildId, userId]);
}

/** Sets everyone to 0 XP and returns the user ids of the members who had XP. */
export async function resetGuild(db, guildId) {
  const { rows } = await db.query(
    'UPDATE leveling_members SET xp = 0 WHERE guild_id = $1 AND xp > 0 RETURNING user_id',
    [guildId],
  );
  return rows.map((r) => r.user_id);
}

/**
 * True only if `column` is null or at least `seconds` old, and then stamps it with `now`.
 * One atomic upsert; no row returned (cooldown still running) means false.
 */
export async function claimCooldown(db, guildId, userId, column, seconds, now = new Date()) {
  if (!COOLDOWN_COLUMNS.has(column)) throw new Error(`unknown cooldown column: ${column}`);
  const { rowCount } = await db.query(
    `INSERT INTO leveling_members (guild_id, user_id, ${column}) VALUES ($1, $2, $3::timestamptz)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET ${column} = EXCLUDED.${column}
       WHERE leveling_members.${column} IS NULL
          OR leveling_members.${column} <= $3::timestamptz - make_interval(secs => $4::double precision)
     RETURNING 1`,
    [guildId, userId, now, seconds],
  );
  return rowCount > 0;
}

// Reward roles: one role per level in `leveling_rewards`.

/** `[{ level, roleId }]` in ascending level order. */
export async function listRewards(db, guildId) {
  const { rows } = await db.query(
    'SELECT level, role_id FROM leveling_rewards WHERE guild_id = $1 ORDER BY level',
    [guildId],
  );
  return rows.map((r) => ({ level: r.level, roleId: r.role_id }));
}

/** Sets the role of a level, replacing the one it had. */
export async function setReward(db, guildId, level, roleId) {
  await db.query(
    `INSERT INTO leveling_rewards (guild_id, level, role_id) VALUES ($1, $2, $3)
     ON CONFLICT (guild_id, level) DO UPDATE SET role_id = EXCLUDED.role_id`,
    [guildId, level, roleId],
  );
}

/** False when the level had no reward. */
export async function removeReward(db, guildId, level) {
  const { rowCount } = await db.query(
    'DELETE FROM leveling_rewards WHERE guild_id = $1 AND level = $2',
    [guildId, level],
  );
  return rowCount > 0;
}

export async function removeRewardsForRole(db, guildId, roleId) {
  await db.query('DELETE FROM leveling_rewards WHERE guild_id = $1 AND role_id = $2', [guildId, roleId]);
}

/** Forgets a deleted role: its reward pairs and its exempt and multiplier rows. */
export async function removeRoleReferences(db, guildId, roleId) {
  await removeRewardsForRole(db, guildId, roleId);
  for (const table of ['leveling_exempt', 'leveling_multipliers']) {
    await db.query(`DELETE FROM ${table} WHERE guild_id = $1 AND kind = 'role' AND target_id = $2`, [guildId, roleId]);
  }
}
