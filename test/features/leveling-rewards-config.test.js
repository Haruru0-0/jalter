import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { getFeature, setFeature } from '../../src/db/settings.js';
import { t } from '../../src/i18n/index.js';
import { createLevelingCommand } from '../../src/features/leveling/commands.js';
import { listRewards, setReward, removeReward, removeRewardsForRole } from '../../src/features/leveling/store.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await resetDb(db); });
after(async () => { await db.end?.(); });

const G = 'g1';
const role = (id, { position = 1, managed = false, perms = [] } = {}) => ({
  id, position, managed, permissions: { has: (p) => perms.includes(p) }, toString: () => `<@&${id}>`,
});

// Bot top role is at 10, the calling admin's at 8.
function makeGuild(roles = []) {
  return {
    id: G,
    ownerId: 'owner',
    members: { me: { roles: { highest: { position: 10 } } } },
    roles: { cache: new Map(roles.map((r) => [r.id, r])) },
  };
}

async function run(sub, { options = {}, manage = true, guild = makeGuild(), group = 'rewards' } = {}) {
  const replies = [];
  const get = (n) => options[n] ?? null;
  const interaction = {
    guildId: G,
    guild,
    user: { id: 'admin' },
    member: {
      id: 'admin',
      guild: { id: G },
      permissions: { has: () => manage },
      roles: { cache: new Map(), highest: { position: 8 } },
    },
    inGuild: () => true,
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => sub,
      getInteger: get,
      getString: get,
      getRole: get,
    },
    reply: async (p) => { replies.push(p); },
  };
  await createLevelingCommand().execute(interaction, { db });
  assert.equal(replies.length, 1);
  return replies[0];
}

const add = (level, r, extra = {}) => run('add', { options: { level, role: r }, ...extra });

test('store: setReward replaces a level, listRewards is ascending and per guild', async () => {
  await setReward(db, G, 10, 'b');
  await setReward(db, G, 2, 'a');
  await setReward(db, G, 10, 'c');
  await setReward(db, 'other', 1, 'z');
  assert.deepEqual(await listRewards(db, G), [{ level: 2, roleId: 'a' }, { level: 10, roleId: 'c' }]);
});

test('store: removeReward says whether something was removed; removeRewardsForRole drops every level of a role', async () => {
  await setReward(db, G, 1, 'a');
  await setReward(db, G, 2, 'b');
  await setReward(db, G, 3, 'a');
  await setReward(db, 'other', 1, 'a');
  assert.equal(await removeReward(db, G, 9), false);
  assert.equal(await removeReward(db, G, 2), true);
  await removeRewardsForRole(db, G, 'a');
  assert.deepEqual(await listRewards(db, G), []);
  assert.deepEqual(await listRewards(db, 'other'), [{ level: 1, roleId: 'a' }]);
});

test('add stores a pair, then replaces the role of that level, even while the feature is off', async () => {
  let reply = await add(5, role('r1'));
  assert.equal(reply.flags, 64);
  assert.equal(reply.content, 'Reaching level 5 now gives <@&r1>.');
  assert.deepEqual(reply.allowedMentions, { parse: [] });
  assert.deepEqual(await listRewards(db, G), [{ level: 5, roleId: 'r1' }]);
  reply = await add(5, role('r2'));
  assert.equal(reply.content, 'Reaching level 5 now gives <@&r2>.');
  assert.deepEqual(await listRewards(db, G), [{ level: 5, roleId: 'r2' }]);
});

test('add refuses dangerous, managed, above-the-bot, @everyone and above-the-caller roles', async () => {
  const cases = [
    [role('d', { perms: ['BanMembers'] }), 'dangerous'],
    [role('m', { managed: true }), 'bot_cannot'],
    [role('high', { position: 10 }), 'bot_cannot'],
    [role(G, { position: 0 }), 'bot_cannot'],
    [role('above', { position: 9 }), 'caller_cannot'],
  ];
  for (const [r, verdict] of cases) {
    const reply = await add(3, r);
    assert.equal(reply.content, t('en', `leveling.rewards.role.${verdict}`), verdict);
    assert.notEqual(reply.content, `leveling.rewards.role.${verdict}`);
    assert.equal(reply.flags, 64);
  }
  assert.deepEqual(await listRewards(db, G), []);
});

test('add refuses a 26th level but still replaces an existing one', async () => {
  for (let level = 1; level <= 25; level += 1) await setReward(db, G, level, `r${level}`);
  let reply = await add(26, role('new'));
  assert.equal(reply.content, 'You can have at most 25 reward roles. Remove one first.');
  assert.equal((await listRewards(db, G)).length, 25);
  reply = await add(25, role('new'));
  assert.equal(reply.content, 'Reaching level 25 now gives <@&new>.');
  const all = await listRewards(db, G);
  assert.equal(all.length, 25);
  assert.deepEqual(all.at(-1), { level: 25, roleId: 'new' });
});

test('add accepts levels 1 and 1000 and refuses 0 and 1001', async () => {
  for (const level of [0, 1001]) {
    const reply = await add(level, role('r1'));
    assert.equal(reply.content, 'The level must be between 1 and 1000.');
  }
  assert.deepEqual(await listRewards(db, G), []);
  await add(1, role('r1'));
  await add(1000, role('r2'));
  assert.deepEqual((await listRewards(db, G)).map((r) => r.level), [1, 1000]);
});

test('remove deletes a level and says so when the level has no reward', async () => {
  await setReward(db, G, 4, 'r1');
  let reply = await run('remove', { options: { level: 7 } });
  assert.equal(reply.content, 'Level 7 has no reward role.');
  assert.equal((await listRewards(db, G)).length, 1);
  reply = await run('remove', { options: { level: 4 } });
  assert.equal(reply.content, 'The reward for level 4 was removed.');
  assert.equal(reply.flags, 64);
  assert.deepEqual(await listRewards(db, G), []);
});

test('list shows the pairs in level order, marks unusable roles and pings nobody', async () => {
  const guild = makeGuild([role('a'), role('b'), role('staff', { perms: ['Administrator'] })]);
  await setReward(db, G, 30, 'a');
  await setReward(db, G, 2, 'b');
  await setReward(db, G, 10, 'staff');
  await setReward(db, G, 40, 'gone');
  const reply = await run('list', { guild });
  assert.equal(reply.content, [
    'Level 2: <@&b>',
    'Level 10: <@&staff> (I cannot give this role)',
    'Level 30: <@&a>',
    'Level 40: <@&gone> (I cannot give this role)',
  ].join('\n'));
  assert.equal(reply.flags, 64);
  assert.deepEqual(reply.allowedMentions, { parse: [] });
});

test('list with nothing set up says so', async () => {
  const reply = await run('list');
  assert.equal(reply.content, 'No reward roles yet. Add one with /leveling rewards add.');
});

test('mode stores rewardMode and keeps the other settings', async () => {
  await setFeature(db, G, 'leveling', { config: { minXp: 3 } });
  let reply = await run('mode', { options: { mode: 'replace' } });
  assert.equal(reply.content, t('en', 'leveling.rewards.mode.replace'));
  assert.notEqual(reply.content, 'leveling.rewards.mode.replace');
  assert.deepEqual((await getFeature(db, G, 'leveling')).config, { minXp: 3, rewardMode: 'replace' });
  reply = await run('mode', { options: { mode: 'stack' } });
  assert.equal(reply.content, t('en', 'leveling.rewards.mode.stack'));
  assert.equal((await getFeature(db, G, 'leveling')).config.rewardMode, 'stack');
});

test('a non-manager is refused on every rewards subcommand and nothing changes', async () => {
  await setReward(db, G, 4, 'r1');
  const calls = [
    ['add', { level: 5, role: role('r2') }],
    ['remove', { level: 4 }],
    ['list', {}],
    ['mode', { mode: 'replace' }],
  ];
  for (const [sub, options] of calls) {
    const reply = await run(sub, { options, manage: false });
    assert.equal(reply.content, t('en', 'common.notAllowed'), sub);
  }
  assert.deepEqual(await listRewards(db, G), [{ level: 4, roleId: 'r1' }]);
  assert.deepEqual((await getFeature(db, G, 'leveling')).config, {});
});

test('replies follow the server language', async () => {
  await setFeature(db, G, 'language', { config: { lang: 'fr' } });
  const reply = await run('remove', { options: { level: 7 } });
  assert.equal(reply.content, t('fr', 'leveling.rewards.missing', { level: 7 }));
  assert.notEqual(reply.content, t('en', 'leveling.rewards.missing', { level: 7 }));
});

test('the rewards group lists its subcommands with level limits and mode choices', () => {
  const group = createLevelingCommand().data.toJSON().options.find((o) => o.name === 'rewards');
  assert.equal(group.type, 2);
  assert.deepEqual(group.options.map((o) => o.name), ['add', 'remove', 'list', 'mode', 'sync']);
  const [addSub, removeSub, , modeSub] = group.options;
  assert.deepEqual(addSub.options.map((o) => [o.name, o.required]), [['level', true], ['role', true]]);
  for (const sub of [addSub, removeSub]) {
    assert.equal(sub.options[0].min_value, 1);
    assert.equal(sub.options[0].max_value, 1000);
  }
  assert.deepEqual(modeSub.options[0].choices.map((c) => c.value), ['stack', 'replace']);
  assert.equal(modeSub.options[0].required, true);
});
