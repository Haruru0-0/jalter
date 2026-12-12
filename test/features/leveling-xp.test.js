import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { setFeature } from '../../src/db/settings.js';
import {
  addXp, setXp, getMember, topMembers, countMembers, countRanked, resetMember, resetGuild, claimCooldown,
} from '../../src/features/leveling/store.js';
import { awardXp } from '../../src/features/leveling/xp.js';
import { levelFromXp } from '../../src/features/leveling/curve.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await resetDb(db); });
after(async () => { await db.end?.(); });

const G = 'g1';

test('addXp chains before and after', async () => {
  assert.deepEqual(await addXp(db, G, 'u1', 10), { before: 0, after: 10 });
  assert.deepEqual(await addXp(db, G, 'u1', 7), { before: 10, after: 17 });
});

test('addXp never goes below 0', async () => {
  await addXp(db, G, 'u1', 5);
  assert.deepEqual(await addXp(db, G, 'u1', -50), { before: 5, after: 0 });
  assert.deepEqual(await addXp(db, G, 'u2', -3), { before: 0, after: 0 });
});

test('20 parallel addXp calls lose nothing', async () => {
  const results = await Promise.all(Array.from({ length: 20 }, () => addXp(db, G, 'u1', 5)));
  assert.equal((await getMember(db, G, 'u1')).xp, 100);
  assert.deepEqual(results.map((r) => r.after).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => (i + 1) * 5));
  assert.deepEqual(results.map((r) => r.before).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i * 5));
});

test('claimCooldown honours the window', async () => {
  const t0 = new Date('2026-01-01T00:00:00Z');
  assert.equal(await claimCooldown(db, G, 'u1', 'last_text_at', 60, t0), true);
  assert.equal(await claimCooldown(db, G, 'u1', 'last_text_at', 60, new Date(t0.getTime() + 30_000)), false);
  assert.equal(await claimCooldown(db, G, 'u1', 'last_text_at', 60, new Date(t0.getTime() + 61_000)), true);
  // other columns are independent
  assert.equal(await claimCooldown(db, G, 'u1', 'last_reaction_at', 60, t0), true);
});

test('claimCooldown parallel calls: exactly one wins', async () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const r = await Promise.all(Array.from({ length: 10 }, () => claimCooldown(db, G, 'u9', 'last_text_at', 60, now)));
  assert.equal(r.filter(Boolean).length, 1);
});

test('claimCooldown rejects unknown columns', async () => {
  await assert.rejects(() => claimCooldown(db, G, 'u1', 'xp', 60, new Date()));
});

test('getMember rank, topMembers, countMembers', async () => {
  await setXp(db, G, 'a', 300);
  await setXp(db, G, 'b', 200);
  await setXp(db, G, 'c', 100);
  assert.deepEqual(await getMember(db, G, 'a'), { xp: 300, rank: 1 });
  assert.deepEqual(await getMember(db, G, 'b'), { xp: 200, rank: 2 });
  assert.equal(await getMember(db, G, 'nobody'), null);
  assert.equal(await countMembers(db, G), 3);
  const top = await topMembers(db, G, 2, 1);
  assert.deepEqual(top.map((m) => [m.userId, m.xp]), [['b', 200], ['c', 100]]);
});

test('resetMember and resetGuild zero the XP and keep the rows', async () => {
  await setXp(db, G, 'a', 5);
  await setXp(db, G, 'b', 5);
  await setXp(db, G, 'zero', 0);
  await setXp(db, 'g2', 'a', 5);
  await resetMember(db, G, 'a');
  assert.equal((await getMember(db, G, 'a')).xp, 0);
  assert.equal(await countMembers(db, G), 3);
  assert.equal(await countRanked(db, G), 1);
  // Only the members who still had XP are reported.
  assert.deepEqual(await resetGuild(db, G), ['b']);
  assert.equal((await getMember(db, G, 'b')).xp, 0);
  assert.equal(await countMembers(db, G), 3);
  assert.equal(await countRanked(db, G), 0);
  assert.deepEqual(await topMembers(db, G, 10), []);
  assert.equal((await getMember(db, 'g2', 'a')).xp, 5);
});

test('awardXp text adds the rolled amount once per cooldown', async () => {
  await setFeature(db, G, 'leveling', { config: { minXp: 20, maxXp: 20, cooldownSec: 60 } });
  const ctx = { db };
  const first = await awardXp(ctx, { guild: { id: G }, userId: 'u1', channelId: 'c1', source: 'text' });
  assert.deepEqual(first, { before: 0, after: 20, levelBefore: levelFromXp(0, 'exponential'), levelAfter: levelFromXp(20, 'exponential') });
  assert.equal(await awardXp(ctx, { guild: { id: G }, userId: 'u1', channelId: 'c1', source: 'text' }), null);
  assert.equal((await getMember(db, G, 'u1')).xp, 20);
});

test('awardXp uses an explicit amount and the injected rand', async () => {
  await setFeature(db, G, 'leveling', { config: { minXp: 10, maxXp: 30 } });
  const r = await awardXp({ db, rand: () => 0 }, { guild: { id: G }, userId: 'u1', source: 'text' });
  assert.equal(r.after, 10);
  const v = await awardXp({ db }, { guild: { id: G }, userId: 'u1', source: 'voice', amount: 7 });
  assert.equal(v.after, 17);
});

test('voice cooldown is 55 s', async () => {
  const t0 = Date.UTC(2026, 0, 1);
  let now = t0;
  const ctx = { db, now: () => new Date(now) };
  const a = { guild: { id: G }, userId: 'u1', source: 'voice', amount: 10 };
  assert.equal((await awardXp(ctx, a)).after, 10);
  now = t0 + 30_000;
  assert.equal(await awardXp(ctx, a), null);
  now = t0 + 61_000;
  assert.equal((await awardXp(ctx, a)).after, 20);
});

test('ctx.now may return epoch milliseconds', async () => {
  const t0 = Date.UTC(2026, 0, 1);
  let now = t0;
  const ctx = { db, now: () => now };
  const a = { guild: { id: G }, userId: 'u1', source: 'text', amount: 5 };
  assert.equal((await awardXp(ctx, a)).after, 5);
  now = t0 + 10_000;
  assert.equal(await awardXp(ctx, a), null);
  now = t0 + 61_000;
  assert.equal((await awardXp(ctx, a)).after, 10);
});

test('addXp and setXp round fractional values', async () => {
  assert.deepEqual(await addXp(db, G, 'u1', 4.6), { before: 0, after: 5 });
  await setXp(db, G, 'u1', 7.4);
  assert.equal((await getMember(db, G, 'u1')).xp, 7);
});

test('addXp returns zeros when the row vanishes mid-call', async () => {
  const fake = { query: async (sql) => (/^\s*UPDATE/.test(sql) ? { rows: [] } : { rows: [] }) };
  assert.deepEqual(await addXp(fake, G, 'u1', 5), { before: 0, after: 0 });
});

test('awardXp without a user id returns null', async () => {
  assert.equal(await awardXp({ db }, { guild: { id: G }, source: 'text', amount: 5 }), null);
  assert.equal(await awardXp({ db }, { guild: { id: G }, member: {}, source: 'text', amount: 5 }), null);
});
