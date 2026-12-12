import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { setFeature } from '../../src/db/settings.js';
import { createEmbed, saveEmbed } from '../../src/features/embeds/store.js';
import { announceLevelUp } from '../../src/features/leveling/levelup.js';
import { awardXp } from '../../src/features/leveling/xp.js';
import { readConfig } from '../../src/features/leveling/config.js';
import { setXp } from '../../src/features/leveling/store.js';
import { createLevelingCommand } from '../../src/features/leveling/commands.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await resetDb(db); });
after(async () => { await db.end?.(); });

const G = 'g1';
const config = (patch) => setFeature(db, G, 'leveling', { config: patch });

const guild = { id: G, name: 'Cafe', ownerId: 'owner', memberCount: 3, createdTimestamp: 0, iconURL: () => null };
const fakeUser = (id = 'u1') => ({ id, username: 'sam', globalName: 'Sam', displayAvatarURL: () => 'https://x.test/a.png' });
const fakeMember = (id = 'u1') => ({ id, displayName: 'Sammy', user: fakeUser(id) });

// A client with channels c1, c2 in this guild and `far` in another one; every send is recorded.
function makeCtx({ fail = () => false, users = {} } = {}) {
  const sends = [];
  const fetched = [];
  const channel = (id, guildId) => ({
    id,
    guildId,
    isTextBased: () => true,
    send: async (payload) => {
      if (fail(payload)) throw new Error('Missing Permissions');
      sends.push({ channelId: id, ...payload });
      return { id: 'm' };
    },
  });
  const channels = { c1: channel('c1', G), c2: channel('c2', G), far: channel('far', 'other') };
  const client = {
    channels: { fetch: async (id) => channels[id] ?? null },
    users: {
      fetch: async (id) => {
        fetched.push(id);
        if (!users[id]) throw new Error('Unknown User');
        return users[id];
      },
    },
  };
  return { ctx: { db, client }, sends, fetched };
}

const up = (over = {}) => ({ guild, member: fakeMember(), level: 3, xp: 400, channelId: 'c1', source: 'text', ...over });

test('text mode sends the default to the active channel, mentioning only the member', async () => {
  const h = makeCtx();
  assert.equal(await announceLevelUp(h.ctx, up()), true);
  assert.deepEqual(h.sends, [{
    channelId: 'c1', content: '<@u1> reached level 3!', allowedMentions: { parse: [], users: ['u1'] },
  }]);
});

test('the default text follows the server language', async () => {
  await setFeature(db, G, 'language', { config: { lang: 'fr' } });
  const h = makeCtx();
  await announceLevelUp(h.ctx, up());
  assert.equal(h.sends[0].content, '<@u1> a atteint le niveau 3 !');
});

test('custom text fills every placeholder', async () => {
  await config({ announceText: '{user} {user_name} {server_name} {level} {xp}' });
  const h = makeCtx();
  await announceLevelUp(h.ctx, up());
  assert.equal(h.sends[0].content, '<@u1> Sammy Cafe 3 400');
});

test('text that expands past the message limit is cut to 2000 characters', async () => {
  await config({ announceText: '{user_name}'.repeat(100) });
  const h = makeCtx();
  await announceLevelUp(h.ctx, up({ member: { ...fakeMember(), displayName: 'x'.repeat(32) } }));
  assert.equal(h.sends[0].content.length, 2000);
});

test('announceChannelId overrides the active channel, for every source', async () => {
  await config({ announceChannelId: 'c2' });
  const h = makeCtx();
  for (const source of ['text', 'voice', 'reaction']) {
    assert.equal(await announceLevelUp(h.ctx, up({ source, channelId: source === 'voice' ? null : 'c1' })), true);
  }
  assert.deepEqual(h.sends.map((s) => s.channelId), ['c2', 'c2', 'c2']);
});

test('voice and reaction without a configured channel send nothing', async () => {
  const h = makeCtx();
  assert.equal(await announceLevelUp(h.ctx, up({ source: 'voice' })), false);
  assert.equal(await announceLevelUp(h.ctx, up({ source: 'reaction' })), false);
  assert.deepEqual(h.sends, []);
});

test('mode off sends nothing', async () => {
  await config({ announceMode: 'off', announceChannelId: 'c2' });
  const h = makeCtx();
  assert.equal(await announceLevelUp(h.ctx, up()), false);
  assert.deepEqual(h.sends, []);
});

test('a configured channel of another server is not used', async () => {
  await config({ announceChannelId: 'far' });
  const h = makeCtx();
  assert.equal(await announceLevelUp(h.ctx, up()), false);
  assert.deepEqual(h.sends, []);
});

const addEmbed = async (name, spec) => {
  await createEmbed(db, G, name);
  await saveEmbed(db, G, name, spec);
};

test('{embed:name} sends the embed with placeholders, with or without text', async () => {
  await addEmbed('welcome', { description: '{user_name} is level {level} with {xp} XP' });
  await config({ announceText: '{embed:welcome}' });
  const h = makeCtx();
  await announceLevelUp(h.ctx, up());
  assert.equal(h.sends[0].content, undefined);
  assert.equal(h.sends[0].embeds[0].toJSON?.().description ?? h.sends[0].embeds[0].description,
    'Sammy is level 3 with 400 XP');
  assert.deepEqual(h.sends[0].allowedMentions, { parse: [], users: ['u1'] });

  await config({ announceText: 'GG {user} {embed:welcome}' });
  await announceLevelUp(h.ctx, up());
  assert.equal(h.sends[1].content, 'GG <@u1>');
  assert.equal(h.sends[1].embeds.length, 1);
});

test('a missing embed falls back to the default text with one warning', async (tc) => {
  const warn = tc.mock.method(console, 'warn', () => {});
  await config({ announceText: '{embed:gone}' });
  const h = makeCtx();
  assert.equal(await announceLevelUp(h.ctx, up()), true);
  assert.equal(h.sends[0].content, '<@u1> reached level 3!');
  assert.equal(h.sends[0].embeds, undefined);
  assert.equal(warn.mock.callCount(), 1);
});

test('a refused embed is retried as text only', async (tc) => {
  tc.mock.method(console, 'warn', () => {});
  await addEmbed('welcome', { description: 'hi' });
  await config({ announceText: '{embed:welcome}' });
  const h = makeCtx({ fail: (p) => Boolean(p.embeds) });
  assert.equal(await announceLevelUp(h.ctx, up()), true);
  assert.deepEqual(h.sends, [{
    channelId: 'c1', content: '<@u1> reached level 3!', allowedMentions: { parse: [], users: ['u1'] },
  }]);
});

test('a send failure does not throw', async (tc) => {
  tc.mock.method(console, 'warn', () => {});
  const h = makeCtx({ fail: () => true });
  assert.equal(await announceLevelUp(h.ctx, up()), false);
});

test('a database failure does not throw', async (tc) => {
  tc.mock.method(console, 'warn', () => {});
  const h = makeCtx();
  h.ctx.db = { query: async () => { throw new Error('down'); } };
  assert.equal(await announceLevelUp(h.ctx, up()), false);
});

test('without a member the user is fetched; if that fails nothing is sent', async () => {
  const h = makeCtx({ users: { u7: fakeUser('u7') } });
  await config({ announceText: '{user} {user_name}' });
  assert.equal(await announceLevelUp(h.ctx, up({ member: null, userId: 'u7' })), true);
  assert.equal(h.sends[0].content, '<@u7> Sam');
  assert.equal(await announceLevelUp(h.ctx, up({ member: null, userId: 'nobody' })), false);
  assert.equal(h.sends.length, 1);
  assert.deepEqual(h.fetched, ['u7', 'nobody']);
});

// Flat curve: 300 XP per level.
const award = (ctx, amount, over = {}) => awardXp(ctx, {
  guild, member: fakeMember(), userId: 'u1', channelId: 'c1', source: 'text', amount, ...over,
});
function clockCtx(opts) {
  const h = makeCtx(opts);
  let at = Date.parse('2026-01-01T00:00:00Z');
  h.ctx.now = () => (at += 3_600_000);
  return h;
}

test('awardXp announces once when the level rose, also for a multi-level jump', async () => {
  await config({ curve: 'flat', announceText: '{level}:{xp}' });
  const h = clockCtx();
  await award(h.ctx, 10);
  assert.equal(h.sends.length, 0);
  const jump = await award(h.ctx, 690);
  assert.deepEqual([jump.levelBefore, jump.levelAfter], [0, 2]);
  assert.deepEqual(h.sends.map((s) => s.content), ['2:700']);
});

test('awardXp does not announce when the level fell', async () => {
  await config({ curve: 'flat' });
  await setXp(db, G, 'u1', 1000);
  const h = clockCtx();
  const r = await award(h.ctx, -900);
  assert.equal(r.levelAfter < r.levelBefore, true);
  assert.equal(h.sends.length, 0);
});

test('awardXp with no member announces using the fetched user', async () => {
  await config({ curve: 'flat' });
  const h = clockCtx({ users: { u1: fakeUser() } });
  const r = await award(h.ctx, 500, { member: null });
  assert.equal(h.sends[0].content, `<@u1> reached level ${r.levelAfter}!`);
});

test('awardXp still awards when the announcement fails', async (tc) => {
  tc.mock.method(console, 'warn', () => {});
  await config({ curve: 'flat' });
  const h = clockCtx({ fail: () => true });
  const r = await award(h.ctx, 500);
  assert.equal(r.after, 500);
});

// --- /leveling message ---

// A chosen channel where only the listed ids may see and post.
const pick = (allowed = ['admin', 'bot']) => ({
  id: 'c2',
  permissionsFor: (who) => ({ has: () => allowed.includes(who.id) }),
});

async function run(sub, { options = {}, manage = true, ctx = makeCtx().ctx } = {}) {
  const replies = [];
  const get = (n) => options[n] ?? null;
  let deferred = null;
  const interaction = {
    guildId: G,
    guild: { ...guild, members: { me: { id: 'bot' } } },
    user: fakeUser('admin'),
    member: {
      ...fakeMember('admin'),
      guild: { id: G },
      permissions: { has: () => manage },
      roles: { cache: new Map() },
    },
    inGuild: () => true,
    options: {
      getSubcommandGroup: () => 'message',
      getSubcommand: () => sub,
      getString: get,
      getChannel: get,
    },
    reply: async (p) => { replies.push(p); },
    deferReply: async (p) => { deferred = p; },
    editReply: async (p) => { replies.push({ ...p, flags: deferred.flags }); },
  };
  await createLevelingCommand().execute(interaction, ctx);
  assert.equal(replies.length, 1);
  return replies[0];
}
const saved = () => readConfig(db, G);

test('command data has the message group with its four subcommands', () => {
  const group = createLevelingCommand().data.toJSON().options.find((o) => o.name === 'message');
  assert.deepEqual(group.options.map((o) => o.name), ['text', 'channel', 'mode', 'test']);
  assert.equal(group.options[0].options[0].max_length, 1500);
});

test('message text saves, and resets to the default when omitted', async () => {
  let reply = await run('text', { options: { text: '  GG {user}  ' } });
  assert.equal(reply.flags, 64);
  assert.equal(reply.content, 'The level-up message is saved.');
  assert.equal((await saved()).announceText, 'GG {user}');
  reply = await run('text');
  assert.equal(reply.content, 'The level-up message is back to the default.');
  assert.equal((await saved()).announceText, null);
});

test('message text refuses blank, too long and unknown embeds, keeping the old value', async () => {
  await config({ announceText: 'old' });
  const cases = [
    ['   ', 'The message cannot be empty.'],
    ['x'.repeat(1501), 'The message can have at most 1500 characters.'],
    ['hi {embed:nope}', 'There is no embed named `nope`. Create it with /embed first.'],
    ['{embed:a name that is too long}', 'There is no embed named `a name that is too long`. Create it with /embed first.'],
  ];
  for (const [text, expected] of cases) {
    const reply = await run('text', { options: { text } });
    assert.equal(reply.content, expected);
    assert.equal(reply.flags, 64);
    assert.deepEqual(reply.allowedMentions, { parse: [] });
    assert.equal((await saved()).announceText, 'old');
  }
  await addEmbed('welcome', { description: 'hi' });
  await run('text', { options: { text: 'x'.repeat(1500) } });
  assert.equal((await saved()).announceText.length, 1500);
  await run('text', { options: { text: '{embed:Welcome}' } });
  assert.equal((await saved()).announceText, '{embed:welcome}');
});

test('message text saves spaced embed tags in the form that sends the embed', async () => {
  await addEmbed('welcome', { description: 'hi' });
  for (const text of ['GG {embed: welcome}', 'GG {embed:welcome }', 'GG {embed: Welcome }']) {
    const reply = await run('text', { options: { text } });
    assert.equal(reply.content, 'The level-up message is saved.');
    assert.equal((await saved()).announceText, 'GG {embed:welcome}');
  }
  const h = makeCtx();
  await announceLevelUp(h.ctx, up());
  assert.equal(h.sends[0].content, 'GG');
  assert.equal(h.sends[0].embeds.length, 1);
});

test('message channel refuses a channel the caller cannot post in', async () => {
  await config({ announceChannelId: 'c1' });
  const reply = await run('channel', { options: { channel: pick(['bot']) } });
  assert.equal(reply.content, 'You do not have permission to see or send messages in that channel.');
  assert.equal(reply.flags, 64);
  assert.equal((await saved()).announceChannelId, 'c1');
});

test('message channel refuses a channel the bot cannot post in', async () => {
  await config({ announceChannelId: 'c1' });
  const reply = await run('channel', { options: { channel: pick(['admin']) } });
  assert.equal(reply.content, 'I cannot see or send messages in <#c2>. Check my permissions there.');
  assert.equal(reply.flags, 64);
  assert.equal((await saved()).announceChannelId, 'c1');
});

test('message channel sets and clears the channel', async () => {
  let reply = await run('channel', { options: { channel: pick() } });
  assert.equal(reply.content, 'Level-up messages now go to <#c2>.');
  assert.equal((await saved()).announceChannelId, 'c2');
  reply = await run('channel');
  assert.equal(reply.content, 'Level-up messages now go to the channel where the member was chatting.');
  assert.equal((await saved()).announceChannelId, null);
});

test('message mode turns the message off and on', async () => {
  let reply = await run('mode', { options: { mode: 'off' } });
  assert.equal(reply.content, 'Level-up messages are off.');
  assert.equal((await saved()).announceMode, 'off');
  reply = await run('mode', { options: { mode: 'text' } });
  assert.equal(reply.content, 'Level-up messages are on.');
  assert.equal((await saved()).announceMode, 'text');
});

test('message test previews to the caller only and posts nothing', async () => {
  await addEmbed('welcome', { description: 'level {level}' });
  await config({ announceText: 'GG {user} {level} {xp} {embed:welcome}', curve: 'flat', announceChannelId: 'c2' });
  const h = makeCtx();
  const reply = await run('test', { ctx: h.ctx });
  assert.equal(reply.flags, 64);
  assert.equal(reply.content, 'GG <@admin> 1 0');
  assert.equal(reply.embeds.length, 1);
  assert.deepEqual(reply.allowedMentions, { parse: [] });
  assert.deepEqual(h.sends, []);
});

test('message commands need the manager permission', async () => {
  const reply = await run('mode', { options: { mode: 'off' }, manage: false });
  assert.equal(reply.flags, 64);
  assert.equal((await saved()).announceMode, 'text');
});
