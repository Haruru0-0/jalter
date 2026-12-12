import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Events } from 'discord.js';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { setFeature } from '../../src/db/settings.js';
import { events } from '../../src/features/leveling/events.js';
import { setReward, setXp, listRewards, removeRoleReferences } from '../../src/features/leveling/store.js';
import { fakeDiscordMember, heldRoles } from '../helpers/discord-member.js';

let db;
before(async () => { db = await testDb(); });
after(async () => { await db.end(); });
beforeEach(async () => { await resetDb(db); });

const G = 'g1';
const role = (id, position = 1) => ({ id, position, managed: false, permissions: { has: () => false } });

function makeGuild(id = G) {
  return {
    id,
    ownerId: 'owner',
    members: { me: { roles: { highest: { position: 10 } }, permissions: { has: () => true } } },
    roles: { cache: new Map([role('r5'), role('r10'), role('r20')].map((r) => [r.id, r])) },
  };
}

function joining({ bot = false, held = [] } = {}) {
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held });
  member.guild = guild;
  member.user = { id: 'u1', bot };
  return { guild, member };
}

// Flat curve: level L needs 300 * L XP.
const setUp = async (enabled = true) => {
  await setFeature(db, G, 'leveling', { enabled, config: { rewardMode: 'stack', curve: 'flat' } });
  for (const [level, id] of [[5, 'r5'], [10, 'r10'], [20, 'r20']]) await setReward(db, G, level, id);
};

const handler = (name) => events.find((e) => e.name === name).execute;
const join = (member) => handler(Events.GuildMemberAdd)({ db }, member);
const deleteRole = (id, guildId = G) => handler(Events.GuildRoleDelete)({ db }, { id, guild: { id: guildId } });

async function rows(table) {
  const { rows: found } = await db.query(
    `SELECT guild_id, kind, target_id FROM ${table} ORDER BY guild_id, kind, target_id`,
  );
  return found.map((r) => `${r.guild_id}:${r.kind}:${r.target_id}`);
}

test('a rejoining member with XP for level 10 gets every reward up to 10', async () => {
  await setUp();
  await setXp(db, G, 'u1', 3000);
  const { member } = joining();
  await join(member);
  assert.deepEqual(heldRoles(member), ['r10', 'r5']);
  assert.deepEqual(member.calls, [['put', 'r5'], ['put', 'r10']]);
});

test('a joining member with no XP row, or 0 XP after a reset, gets nothing and no error', async (t) => {
  await setUp();
  const warn = t.mock.method(console, 'warn', () => {});
  const fresh = joining();
  await join(fresh.member);
  await setXp(db, G, 'u1', 0);
  const reset = joining();
  await join(reset.member);
  for (const { guild, member } of [fresh, reset]) {
    assert.deepEqual(member.calls, []);
    assert.deepEqual(guild.members.fetches ?? [], []);
  }
  assert.equal(warn.mock.callCount(), 0);
});

test('a joining bot is ignored', async () => {
  await setUp();
  await setXp(db, G, 'u1', 3000);
  const { member } = joining({ bot: true });
  await join(member);
  assert.deepEqual(member.calls, []);
});

test('nothing happens on join with the feature off', async () => {
  await setUp(false);
  await setXp(db, G, 'u1', 3000);
  const { member } = joining();
  await join(member);
  assert.deepEqual(member.calls, []);
});

async function seedReferences() {
  await db.query(
    `INSERT INTO leveling_exempt (guild_id, kind, target_id) VALUES
       ('g1', 'role', 'r10'), ('g1', 'role', 'r5'), ('g1', 'channel', 'r10'), ('g2', 'role', 'r10')`,
  );
  await db.query(
    `INSERT INTO leveling_multipliers (guild_id, kind, target_id, factor) VALUES
       ('g1', 'role', 'r10', 2), ('g1', 'role', 'r5', 2), ('g1', 'channel', 'r10', 2), ('g2', 'role', 'r10', 2)`,
  );
}

const KEPT = ['g1:channel:r10', 'g1:role:r5', 'g2:role:r10'];

test('deleting a role removes its reward pairs and its exempt and multiplier rows, even with the feature off', async () => {
  await setUp(false);
  await setReward(db, G, 30, 'r10');
  await setReward(db, 'g2', 10, 'r10');
  await seedReferences();
  await deleteRole('r10');
  assert.deepEqual(await listRewards(db, G), [{ level: 5, roleId: 'r5' }, { level: 20, roleId: 'r20' }]);
  assert.deepEqual(await listRewards(db, 'g2'), [{ level: 10, roleId: 'r10' }]);
  assert.deepEqual(await rows('leveling_exempt'), KEPT);
  assert.deepEqual(await rows('leveling_multipliers'), KEPT);
});

test('removeRoleReferences is callable on its own', async () => {
  await setUp();
  await seedReferences();
  await removeRoleReferences(db, G, 'r10');
  assert.deepEqual(await listRewards(db, G), [{ level: 5, roleId: 'r5' }, { level: 20, roleId: 'r20' }]);
  assert.deepEqual(await rows('leveling_exempt'), KEPT);
  assert.deepEqual(await rows('leveling_multipliers'), KEPT);
});
