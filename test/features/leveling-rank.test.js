import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { setFeature } from '../../src/db/settings.js';
import { t } from '../../src/i18n/index.js';
import { setXp } from '../../src/features/leveling/store.js';
import { commands, rankEmbed, leaderboardEmbed } from '../../src/features/leveling/index.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await resetDb(db); });
after(async () => { await db.end?.(); });

const G = 'g1';
const rank = commands.find((c) => c.data.name === 'rank');
const board = commands.find((c) => c.data.name === 'leaderboard');
const ctx = () => ({ db, client: { guilds: { cache: new Map() } } });
const enable = () => setFeature(db, G, 'leveling', { enabled: true });

function makeInteraction({ user = null, page = null } = {}) {
  const replies = [];
  const self = { id: 'me', username: 'Me', displayAvatarURL: () => 'https://x/me.png' };
  return {
    replies,
    guildId: G,
    user: self,
    member: { id: 'me', guild: { id: G }, permissions: { has: () => false }, roles: { cache: new Map(), highest: { position: 1 } } },
    inGuild: () => true,
    options: { getUser: () => user, getInteger: () => page },
    reply: async (p) => { replies.push(p); },
  };
}
const run = async (cmd, args) => {
  const i = makeInteraction(args);
  await cmd.execute(i, ctx());
  return i.replies[i.replies.length - 1];
};

test('exports three commands: leveling, rank, leaderboard', () => {
  assert.deepEqual(commands.map((c) => c.data.name), ['leveling', 'rank', 'leaderboard']);
});

test('/rank shows level 1, 150/155 and rank 1 for 250 XP', async () => {
  await enable();
  await setXp(db, G, 'me', 250);
  await setXp(db, G, 'other', 10);
  const reply = await run(rank);
  const e = reply.embeds[0].toJSON();
  assert.equal(e.title, 'Me');
  const text = JSON.stringify(e);
  assert.match(text, /\b1\b/);
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.level')).value, '1');
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.rank')).value, '#1');
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.xp')).value, '250');
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.progress')).value, '150 / 155');
});

test('/rank of a member with no row shows level 0, 0 XP and no crash', async () => {
  await enable();
  await setXp(db, G, 'other', 40);
  const reply = await run(rank);
  const e = reply.embeds[0].toJSON();
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.level')).value, '0');
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.xp')).value, '0');
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.progress')).value, '0 / 100');
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.rank')).value, '-');
});

test('/rank of another member uses that member', async () => {
  await enable();
  await setXp(db, G, 'u2', 100);
  const user = { id: 'u2', username: 'Two', displayAvatarURL: () => 'https://x/2.png' };
  const e = (await run(rank, { user })).embeds[0].toJSON();
  assert.equal(e.title, 'Two');
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.level')).value, '1');
});

test('/leaderboard page 1 lists 10 in XP order, page 2 starts at 11', async () => {
  await enable();
  for (let n = 1; n <= 12; n++) await setXp(db, G, `u${n}`, n * 10);
  const p1 = (await run(board)).embeds[0].toJSON();
  const lines1 = p1.description.split('\n');
  assert.equal(lines1.length, 10);
  assert.match(lines1[0], /^1\. <@u12> .*120/);
  assert.match(lines1[9], /^10\. <@u3> .*30/);
  const p2 = (await run(board, { page: 2 })).embeds[0].toJSON();
  const lines2 = p2.description.split('\n');
  assert.equal(lines2.length, 2);
  assert.match(lines2[0], /^11\. <@u2> .*20/);
  assert.match(lines2[1], /^12\. <@u1> .*10/);
  assert.equal(p2.footer.text, t('en', 'leveling.board.footer', { page: 2, pages: 2 }));
});

test('/leaderboard past the end clamps to the last page', async () => {
  await enable();
  for (let n = 1; n <= 12; n++) await setXp(db, G, `u${n}`, n * 10);
  const e = (await run(board, { page: 99 })).embeds[0].toJSON();
  assert.equal(e.footer.text, t('en', 'leveling.board.footer', { page: 2, pages: 2 }));
  assert.match(e.description, /^11\. /);
});

test('/leaderboard of an empty server replies with the empty state', async () => {
  await enable();
  const reply = await run(board);
  assert.equal(reply.content, t('en', 'leveling.board.empty'));
});

test('/leaderboard leaves out members at 0 XP, also from the page total', async () => {
  await enable();
  for (let n = 1; n <= 10; n++) await setXp(db, G, `u${n}`, n * 10);
  for (let n = 1; n <= 5; n++) await setXp(db, G, `zero${n}`, 0);
  const e = (await run(board, { page: 99 })).embeds[0].toJSON();
  assert.equal(e.footer.text, t('en', 'leveling.board.footer', { page: 1, pages: 1 }));
  assert.equal(e.description.split('\n').length, 10);
  assert.doesNotMatch(e.description, /zero/);
});

test('/leaderboard with only 0 XP rows shows the empty state', async () => {
  await enable();
  await setXp(db, G, 'u1', 0);
  const reply = await run(board);
  assert.equal(reply.content, t('en', 'leveling.board.empty'));
});

test('/rank of a member at 0 XP has no rank number', async () => {
  await enable();
  await setXp(db, G, 'other', 10);
  await setXp(db, G, 'me', 0);
  const e = (await run(rank)).embeds[0].toJSON();
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.rank')).value, '-');
});

test('leaderboard replies never ping', async () => {
  await enable();
  await setXp(db, G, 'u1', 5);
  const reply = await run(board);
  assert.deepEqual(reply.allowedMentions, { parse: [] });
});

test('both commands refuse when the feature is off', async () => {
  for (const cmd of [rank, board]) {
    const reply = await run(cmd);
    assert.equal(reply.content, t('en', 'common.featureOff', { command: '/leveling enable' }));
  }
});

test('both commands are open to everyone, not manager-only', async () => {
  await enable();
  for (const cmd of [rank, board]) {
    const reply = await run(cmd);
    assert.notEqual(reply.content, t('en', 'common.notAllowed'));
  }
});

test('embed builders are pure', () => {
  const e = rankEmbed('en', { user: { username: 'A', displayAvatarURL: () => 'https://x/a.png' }, level: 3, into: 5, needed: 10, xp: 99, rank: 2 }).toJSON();
  assert.equal(e.fields.find((f) => f.name === t('en', 'leveling.rank.progress')).value, '5 / 10');
  const b = leaderboardEmbed('en', [{ userId: 'z', xp: 7, position: 4, level: 0 }], 1, 3).toJSON();
  assert.match(b.description, /^4\. <@z>/);
});
