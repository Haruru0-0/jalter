import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { setFeature } from '../../src/db/settings.js';
import { t } from '../../src/i18n/index.js';
import { setReward, removeReward, setXp } from '../../src/features/leveling/store.js';
import { awardXp } from '../../src/features/leveling/xp.js';
import { createLevelingCommand } from '../../src/features/leveling/commands.js';
import {
  rewardsFor, syncRewardRoles, syncAll, createRewardAlert,
} from '../../src/features/leveling/rewards.js';
import { FEATURES, setupCommand } from '../../src/core/registry.js';
import { fakeDiscordMember, heldRoles } from '../helpers/discord-member.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await resetDb(db); });
after(async () => { await db.end?.(); });

const G = 'g1';
const role = (id, { position = 1, managed = false, perms = [] } = {}) => ({
  id, position, managed, permissions: { has: (p) => perms.includes(p) },
});

// Bot top role at 10 with Manage Roles; reward roles r5, r10, r20 below it, 'high' above it, 'other' a non-reward role.
function makeGuild({ roles, manageRoles = true } = {}) {
  const list = roles ?? [role('r5'), role('r10'), role('r20'), role('other'), role('high', { position: 11 })];
  return {
    id: G,
    ownerId: 'owner',
    members: {
      me: {
        roles: { highest: { position: 10 } },
        permissions: { has: (p) => manageRoles && p === 'ManageRoles' },
      },
    },
    roles: { cache: new Map(list.map((r) => [r.id, r])) },
  };
}

async function seedRewards(pairs = [[5, 'r5'], [10, 'r10'], [20, 'r20']]) {
  for (const [level, id] of pairs) await setReward(db, G, level, id);
}

// Flat curve: level L needs 300 * L XP.
const setMode = (rewardMode) => setFeature(db, G, 'leveling', { enabled: true, config: { rewardMode, curve: 'flat' } });

// Never sends a mod log unless a test asks for it.
const noAlert = { alert: async () => {} };

// Saves the XP of `level` (flat curve) for the member, then syncs: the sync reads the level from the DB.
async function syncAt(guild, member, level, deps = noAlert) {
  await setXp(db, G, member.id, 300 * level);
  return syncRewardRoles({ db }, guild, member, deps);
}

async function quiet(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

const R = [{ level: 5, roleId: 'r5' }, { level: 10, roleId: 'r10' }, { level: 20, roleId: 'r20' }];

test('rewardsFor: stack keeps every reached reward, replace only the highest, nothing below the first', () => {
  assert.deepEqual(rewardsFor(12, R, 'stack'), ['r5', 'r10']);
  assert.deepEqual(rewardsFor(12, R, 'replace'), ['r10']);
  assert.deepEqual(rewardsFor(4, R, 'stack'), []);
  assert.deepEqual(rewardsFor(4, R, 'replace'), []);
  assert.deepEqual(rewardsFor(20, R, 'stack'), ['r5', 'r10', 'r20']);
  assert.deepEqual(rewardsFor(5, R, 'replace'), ['r5']);
  // Order of the input does not matter; a role at two levels is listed once.
  assert.deepEqual(rewardsFor(30, [R[2], R[0], { level: 25, roleId: 'r5' }], 'stack'), ['r5', 'r20']);
  assert.deepEqual(rewardsFor(30, [R[2], R[0], { level: 25, roleId: 'r5' }], 'replace'), ['r5']);
});

test('sync in stack mode adds every missing reached role and keeps the ones held', async () => {
  await seedRewards();
  await setMode('stack');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['r5', 'other'] });
  const result = await syncAt(guild, member, 12, noAlert);
  assert.deepEqual(result, { added: ['r10'], removed: [], skipped: [] });
  assert.deepEqual(heldRoles(member), ['other', 'r10', 'r5']);
  assert.deepEqual(member.calls, [['put', 'r10']]);
});

test('sync in replace mode adds the highest role and removes the lower one, one call per role', async () => {
  await seedRewards();
  await setMode('replace');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['r5', 'other'] });
  const result = await syncAt(guild, member, 12, noAlert);
  assert.deepEqual(result, { added: ['r10'], removed: ['r5'], skipped: [] });
  assert.deepEqual(heldRoles(member), ['other', 'r10']);
  assert.deepEqual(member.calls, [['put', 'r10'], ['delete', 'r5']]);
});

test('sync decides on a freshly fetched member, not the stale cache', async () => {
  await seedRewards();
  await setMode('replace');
  const guild = makeGuild();
  // Discord already holds r10 but the cached view does not show it yet.
  const member = fakeDiscordMember(guild, { id: 'u1', held: [] });
  member.server.add('r10');
  const result = await syncAt(guild, member, 12, noAlert);
  assert.deepEqual(result, { added: [], removed: [], skipped: [] });
  assert.deepEqual(member.calls, []);
  assert.deepEqual(guild.members.fetches, [{ user: 'u1', force: true }]);
});

test('sync never touches a role that is not a reward role', async () => {
  await seedRewards();
  await setMode('replace');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['other', 'high', 'r20'] });
  const result = await syncAt(guild, member, 0, noAlert);
  assert.deepEqual(result, { added: [], removed: ['r20'], skipped: [] });
  assert.deepEqual(heldRoles(member), ['high', 'other']);
  assert.deepEqual(member.calls, [['delete', 'r20']]);
});

test('when the level falls below a reward its role is removed, in both modes', async () => {
  await seedRewards();
  for (const mode of ['stack', 'replace']) {
    await setMode(mode);
    const guild = makeGuild();
    const member = fakeDiscordMember(guild, { id: 'u1', held: mode === 'stack' ? ['r5', 'r10'] : ['r10'] });
    const result = await syncAt(guild, member, 7, noAlert);
    assert.deepEqual(result, { added: mode === 'replace' ? ['r5'] : [], removed: ['r10'], skipped: [] }, mode);
    assert.deepEqual(heldRoles(member), ['r5'], mode);
    const down = await syncAt(guild, member, 0, noAlert);
    assert.deepEqual(down, { added: [], removed: ['r5'], skipped: [] }, mode);
    assert.deepEqual(heldRoles(member), [], mode);
  }
});

test('a role the bot cannot give is skipped, the others still apply, and the log is sent once per hour', async () => {
  await setReward(db, G, 1, 'staff');
  await setReward(db, G, 2, 'high');
  await setReward(db, G, 3, 'r5');
  await setReward(db, G, 4, 'gone');
  await setMode('stack');
  const guild = makeGuild({ roles: [role('r5'), role('high', { position: 11 }), role('staff', { perms: ['ManageRoles'] })] });
  const logs = [];
  let now = 1_000_000;
  const alert = createRewardAlert({ now: () => now, log: async (ctx, g, ids) => { logs.push([g.id, ids]); } });

  const member = fakeDiscordMember(guild, { id: 'u1', held: [] });
  const result = await syncAt(guild, member, 9, { alert });
  assert.deepEqual(result, { added: ['r5'], removed: [], skipped: ['staff', 'high', 'gone'] });
  assert.deepEqual(heldRoles(member), ['r5']);
  assert.deepEqual(member.calls, [['put', 'r5']]);

  now += 30 * 60 * 1000;
  const again = await syncAt(guild, member, 9, { alert });
  assert.deepEqual(again.skipped, ['staff', 'high', 'gone']);
  assert.deepEqual(logs, [[G, ['staff', 'high', 'gone']]]);

  now += 31 * 60 * 1000;
  await syncAt(guild, member, 9, { alert });
  assert.equal(logs.length, 2);
});

test('a surplus role the bot cannot manage is skipped, not removed', async () => {
  await setReward(db, G, 5, 'r5');
  await setReward(db, G, 10, 'high');
  await setMode('stack');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['r5', 'high'] });
  const result = await syncAt(guild, member, 6, noAlert);
  assert.deepEqual(result, { added: [], removed: [], skipped: ['high'] });
  assert.deepEqual(heldRoles(member), ['high', 'r5']);
  assert.deepEqual(member.calls, []);
});

test('without Manage Roles every change is skipped and nothing is called', async () => {
  await seedRewards();
  await setMode('replace');
  const guild = makeGuild({ manageRoles: false });
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['r5'] });
  const logs = [];
  const alert = createRewardAlert({ log: async (ctx, g, ids) => { logs.push(ids); } });
  const result = await syncAt(guild, member, 12, { alert });
  assert.deepEqual(result, { added: [], removed: [], skipped: ['r10', 'r5'] });
  assert.deepEqual(member.calls, []);
  assert.deepEqual(logs, [['r10', 'r5']]);
});

test('a thrown roles.add does not propagate: the role is skipped and the rest still applies', async () => {
  await seedRewards();
  await setMode('replace');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['r5'] });
  member.failOn.add('put');
  const result = await quiet(() => syncAt(guild, member, 12, noAlert));
  assert.deepEqual(result, { added: [], removed: ['r5'], skipped: ['r10'] });
  assert.deepEqual(heldRoles(member), []);
});

test('a member who cannot be fetched (left the server) changes nothing and does not throw', async () => {
  await seedRewards();
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: [] });
  guild.members.failFetch = true;
  const result = await quiet(() => syncAt(guild, member, 12, noAlert));
  assert.deepEqual(result, { added: [], removed: [], skipped: [] });
  assert.deepEqual(member.calls, []);
});

test('no reward roles configured: no fetch, no change', async () => {
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['other'] });
  const result = await syncAt(guild, member, 50, noAlert);
  assert.deepEqual(result, { added: [], removed: [], skipped: [] });
  assert.deepEqual(guild.members.fetches, []);
});

test('awardXp that crosses level 5 syncs once and gives the role; one that does not cross never fetches', async () => {
  await seedRewards();
  await setMode('stack');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: [] });
  await setXp(db, G, 'u1', 1490); // flat curve: level 4, level 5 at 1500
  const ctx = { db, now: () => new Date('2026-01-01T00:00:00Z') };
  const small = await awardXp(ctx, { guild, member, userId: 'u1', channelId: 'c', source: 'voice', amount: 5 });
  assert.deepEqual([small.levelBefore, small.levelAfter], [4, 4]);
  assert.deepEqual(guild.members.fetches, []);

  const ctx2 = { db, now: () => new Date('2026-01-01T00:02:00Z') };
  const cross = await awardXp(ctx2, { guild, member, userId: 'u1', channelId: 'c', source: 'voice', amount: 10 });
  assert.deepEqual([cross.levelBefore, cross.levelAfter], [4, 5]);
  assert.equal(guild.members.fetches.length, 1);
  assert.deepEqual(heldRoles(member), ['r5']);
});

test('awardXp that drops a level removes the reward role', async () => {
  await seedRewards();
  await setMode('stack');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: ['r5'] });
  await setXp(db, G, 'u1', 1500);
  const ctx = { db, now: () => new Date('2026-01-01T00:00:00Z') };
  const r = await awardXp(ctx, { guild, member, userId: 'u1', channelId: 'c', source: 'voice', amount: -10 });
  assert.deepEqual([r.levelBefore, r.levelAfter], [5, 4]);
  assert.deepEqual(heldRoles(member), []);
});

test('a sync failure never breaks awarding XP', async () => {
  await seedRewards();
  await setMode('stack');
  const guild = makeGuild();
  guild.members.fetch = () => { throw new Error('boom'); };
  guild.roles = null; // anything touching roles would throw too
  await setXp(db, G, 'u1', 1490);
  const ctx = { db, now: () => new Date('2026-01-01T00:00:00Z') };
  const r = await quiet(() => awardXp(ctx, { guild, member: null, userId: 'u1', channelId: 'c', source: 'voice', amount: 20 }));
  assert.deepEqual(r, { before: 1490, after: 1510, levelBefore: 4, levelAfter: 5 });
});

// A guild holding several fake members: fetch dispatches on the user id.
function multiGuild(held) {
  const guild = makeGuild();
  const members = {};
  const fetches = [];
  for (const [id, roles] of Object.entries(held)) {
    const g = makeGuild();
    members[id] = fakeDiscordMember(g, { id, held: roles });
    members[id].fetchVia = g.members.fetch;
  }
  guild.members.fetch = async (arg) => {
    fetches.push(arg);
    const m = members[arg?.user];
    if (!m) throw new Error('Unknown Member');
    return m.fetchVia(arg);
  };
  return { guild, members, fetches };
}

test('syncAll walks every member with XP, paced, and sums the changes', async () => {
  await seedRewards();
  await setMode('replace');
  await setXp(db, G, 'a', 300 * 12); // level 12
  await setXp(db, G, 'b', 300 * 3); // level 3
  await setXp(db, G, 'left', 300 * 25); // no longer in the server
  await setXp(db, 'other-guild', 'a', 300 * 25);
  const { guild, members } = multiGuild({ a: ['r5'], b: ['r20', 'other'] });
  const sleeps = [];
  const result = await quiet(() => syncAll({ db }, guild, { delayMs: 7, sleep: async (ms) => { sleeps.push(ms); }, ...noAlert }));
  assert.deepEqual(result, { members: 3, added: 1, removed: 2, skipped: 0 });
  assert.deepEqual(heldRoles(members.a), ['r10']);
  assert.deepEqual(heldRoles(members.b), ['other']);
  assert.deepEqual(sleeps, [7, 7]);
});

test('syncAll refuses to run twice at once for a guild', async () => {
  await seedRewards();
  await setMode('stack');
  await setXp(db, G, 'a', 300 * 12);
  const { guild } = multiGuild({ a: [] });
  let release;
  const gate = new Promise((r) => { release = r; });
  await setXp(db, G, 'b', 300 * 12);
  const first = syncAll({ db }, guild, { delayMs: 1, sleep: () => gate, ...noAlert });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await syncAll({ db }, guild, noAlert), null);
  const interaction = syncInteraction(guild);
  await createLevelingCommand().execute(interaction, { db });
  assert.deepEqual(interaction.sent.map(([k, p]) => [k, p.content, p.flags]),
    [['reply', t('en', 'leveling.rewards.sync.busy'), 64]]);
  release();
  assert.equal((await quiet(() => first)).members, 2);
});

// Interaction double for /leveling rewards sync.
function syncInteraction(guild, { manage = true } = {}) {
  const sent = [];
  return {
    sent,
    guildId: G,
    guild,
    user: { id: 'admin' },
    member: { id: 'admin', guild: { id: G }, permissions: { has: () => manage }, roles: { cache: new Map(), highest: { position: 8 } } },
    inGuild: () => true,
    options: { getSubcommandGroup: () => 'rewards', getSubcommand: () => 'sync' },
    reply: async (p) => { sent.push(['reply', p]); },
    editReply: async (p) => { sent.push(['edit', p]); },
  };
}

test('/leveling rewards sync replies ephemerally first, then gives a member who already qualifies the role', async () => {
  await seedRewards();
  await setMode('stack');
  await setXp(db, G, 'a', 300 * 10);
  const { guild, members } = multiGuild({ a: [] });
  const interaction = syncInteraction(guild);
  await createLevelingCommand().execute(interaction, { db });
  assert.deepEqual(heldRoles(members.a), ['r10', 'r5']);
  const [first, second] = interaction.sent;
  assert.equal(first[0], 'reply');
  assert.equal(first[1].flags, 64);
  assert.equal(first[1].content, t('en', 'leveling.rewards.sync.started', { count: 1 }));
  assert.equal(second[0], 'edit');
  assert.equal(second[1].content, t('en', 'leveling.rewards.sync.done', { count: 1, added: 2, removed: 0, skipped: 0 }));
  assert.equal(second[1].content, 'Reward roles synced for 1 members: 2 given, 0 removed, 0 skipped.');
});

test('/leveling rewards sync with no rewards says so, and a non-manager is refused', async () => {
  await setMode('stack');
  const { guild } = multiGuild({});
  let interaction = syncInteraction(guild);
  await createLevelingCommand().execute(interaction, { db });
  assert.deepEqual(interaction.sent.map(([k, p]) => [k, p.content]), [['reply', t('en', 'leveling.rewards.none')]]);

  await seedRewards();
  await setXp(db, G, 'a', 300 * 10);
  interaction = syncInteraction(guild, { manage: false });
  await createLevelingCommand().execute(interaction, { db });
  assert.deepEqual(interaction.sent.map(([k, p]) => [k, p.content]), [['reply', t('en', 'common.notAllowed')]]);
});

test('a reward removed during a syncAll run is not granted to the members still to come', async () => {
  await seedRewards();
  await setMode('stack');
  await setXp(db, G, 'a', 300 * 12);
  await setXp(db, G, 'b', 300 * 12);
  const { guild, members } = multiGuild({ a: [], b: [] });
  // The admin removes the level 10 reward while the run waits between a and b.
  const sleep = async () => { await removeReward(db, G, 10); };
  const result = await syncAll({ db }, guild, { delayMs: 1, sleep, ...noAlert });
  assert.deepEqual(result, { members: 2, added: 3, removed: 0, skipped: 0 });
  assert.deepEqual(heldRoles(members.a), ['r10', 'r5']);
  assert.deepEqual(heldRoles(members.b), ['r5']);
});

test('XP raised after syncAll read the page keeps the role the member just earned', async () => {
  await seedRewards();
  await setMode('replace');
  await setXp(db, G, 'a', 300 * 3);
  await setXp(db, G, 'b', 300 * 3);
  const { guild, members } = multiGuild({ a: [], b: ['r10'] });
  // b reaches level 12 (and earns r10) after the page with b's old XP was read.
  const sleep = async () => { await setXp(db, G, 'b', 300 * 12); };
  const result = await syncAll({ db }, guild, { delayMs: 1, sleep, ...noAlert });
  assert.deepEqual(result, { members: 2, added: 0, removed: 0, skipped: 0 });
  assert.deepEqual(heldRoles(members.b), ['r10']);
  assert.deepEqual(members.b.calls, []);
});

test('the level is read inside the member lock: a sync queued with older XP still applies the newest XP', async () => {
  await seedRewards();
  await setMode('replace');
  const guild = makeGuild();
  const member = fakeDiscordMember(guild, { id: 'u1', held: [] });
  await setXp(db, G, 'u1', 300 * 5);
  const first = syncRewardRoles({ db }, guild, member, noAlert);
  const second = syncRewardRoles({ db }, guild, member, noAlert);
  await setXp(db, G, 'u1', 300 * 12);
  await Promise.all([first, second]);
  assert.deepEqual(heldRoles(member), ['r10']);
});

test('/leveling rewards sync is refused while the feature is off, and syncAll stops when it is off', async () => {
  await seedRewards();
  await setFeature(db, G, 'leveling', { enabled: false, config: { curve: 'flat' } });
  await setXp(db, G, 'a', 300 * 12);
  const { guild, members } = multiGuild({ a: [] });
  const interaction = syncInteraction(guild);
  await createLevelingCommand().execute(interaction, { db });
  const command = `/${setupCommand(FEATURES.find((f) => f.key === 'leveling'))}`;
  assert.deepEqual(interaction.sent.map(([k, p]) => [k, p.content, p.flags]),
    [['reply', t('en', 'common.featureOff', { command }), 64]]);
  assert.deepEqual(await syncAll({ db }, guild, noAlert), { members: 0, added: 0, removed: 0, skipped: 0 });
  assert.deepEqual(heldRoles(members.a), []);
  assert.deepEqual(members.a.calls, []);
});