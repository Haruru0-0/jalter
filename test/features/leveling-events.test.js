import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Events } from 'discord.js';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { setFeature } from '../../src/db/settings.js';
import { createEvents, events } from '../../src/features/leveling/events.js';
import { events as featureEvents } from '../../src/features/leveling/index.js';

let db;
before(async () => { db = await testDb(); });
after(async () => { await db.end(); });
beforeEach(async () => { await resetDb(db); });

const enable = () => setFeature(db, 'g1', 'leveling', { enabled: true });

let seq = 0;
function fakeMessage(over = {}) {
  seq += 1;
  const member = { id: 'u2' };
  return {
    id: `lmsg-${seq}`,
    channelId: 'c1',
    guild: { id: 'g1' },
    guildId: 'g1',
    member,
    webhookId: null,
    system: false,
    author: { id: 'u2', bot: false },
    ...over,
  };
}

function build(over = {}) {
  const calls = { award: [], outcome: [] };
  const deps = {
    awardXp: async (ctx, args) => { calls.award.push(args); return null; },
    awaitOutcome: async (id) => { calls.outcome.push(id); return over.outcome ?? 'clean'; },
    ...over.deps,
  };
  const [event] = createEvents(deps);
  const ctx = { db, client: { user: { id: 'bot' } } };
  return { calls, run: (msg) => event.execute(ctx, msg) };
}

test('exports the MessageCreate, member join and role delete events, wired into the feature', () => {
  assert.deepEqual(events.map((e) => e.name), [Events.MessageCreate, Events.GuildMemberAdd, Events.GuildRoleDelete]);
  assert.equal(featureEvents, events);
});

test('a normal message with the feature on awards text XP once', async () => {
  await enable();
  const h = build();
  const msg = fakeMessage();
  await h.run(msg);
  assert.equal(h.calls.award.length, 1);
  const a = h.calls.award[0];
  assert.equal(a.source, 'text');
  assert.equal(a.userId, 'u2');
  assert.equal(a.channelId, 'c1');
  assert.equal(a.guild.id, 'g1');
  assert.equal(a.member, msg.member);
  assert.deepEqual(h.calls.outcome, [msg.id]);
});

test('feature off: nothing is awarded and the outcome is not awaited', async () => {
  const h = build();
  await h.run(fakeMessage());
  assert.equal(h.calls.award.length, 0);
  assert.equal(h.calls.outcome.length, 0);
});

test('bot, webhook, system, DM and own messages are ignored', async () => {
  await enable();
  const h = build();
  await h.run(fakeMessage({ author: { id: 'x', bot: true } }));
  await h.run(fakeMessage({ webhookId: 'w1' }));
  await h.run(fakeMessage({ system: true }));
  await h.run(fakeMessage({ guild: null, guildId: null }));
  await h.run(fakeMessage({ author: { id: 'bot', bot: false } }));
  assert.equal(h.calls.award.length, 0);
});

test('a message auto-mod acted on gives no XP', async () => {
  await enable();
  const h = build({ outcome: 'acted' });
  await h.run(fakeMessage());
  assert.equal(h.calls.outcome.length, 1);
  assert.equal(h.calls.award.length, 0);
});

test('an error inside the handler does not propagate', async () => {
  await enable();
  const h = build({ deps: { awardXp: async () => { throw new Error('boom'); } } });
  await assert.doesNotReject(() => h.run(fakeMessage()));
});
