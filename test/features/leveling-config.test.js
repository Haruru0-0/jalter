import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { getFeature, setFeature } from '../../src/db/settings.js';
import { t } from '../../src/i18n/index.js';
import { readConfig, checkConfig, DEFAULTS, RANGES } from '../../src/features/leveling/config.js';
import { createLevelingCommand } from '../../src/features/leveling/commands.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await resetDb(db); });
after(async () => { await db.end?.(); });

const G = 'g1';

function makeInteraction({ sub, options = {}, manage = true } = {}) {
  const replies = [];
  const get = (n) => options[n] ?? null;
  return {
    replies,
    guildId: G,
    user: { id: 'admin' },
    member: {
      id: 'admin',
      guild: { id: G },
      permissions: { has: () => manage },
      roles: { cache: new Map(), highest: { position: 10 } },
    },
    inGuild: () => true,
    options: {
      getSubcommand: () => sub,
      getInteger: get,
      getString: get,
      getBoolean: get,
    },
    reply: async (p) => { replies.push(p); },
  };
}

const cmd = createLevelingCommand();
const ctx = () => ({ db, client: { guilds: { cache: new Map() } } });
const run = async (args) => {
  const i = makeInteraction(args);
  await cmd.execute(i, ctx());
  return i;
};
const last = (i) => i.replies[i.replies.length - 1];
const raw = async () => (await getFeature(db, G, 'leveling')).config;

test('readConfig on an empty guild equals the defaults', async () => {
  assert.deepEqual(await readConfig(db, G), DEFAULTS);
  assert.equal(DEFAULTS.curve, 'exponential');
  assert.equal(DEFAULTS.cooldownSec, 60);
});

test('readConfig merges saved values over the defaults', async () => {
  await setFeature(db, G, 'leveling', { config: { minXp: 3, curve: 'flat' } });
  const cfg = await readConfig(db, G);
  assert.equal(cfg.minXp, 3);
  assert.equal(cfg.curve, 'flat');
  assert.equal(cfg.maxXp, DEFAULTS.maxXp);
});

test('checkConfig rejects minXp above maxXp after the merge', () => {
  const res = checkConfig({ minXp: 30 }, { ...DEFAULTS, maxXp: 25 });
  assert.equal(res.ok, false);
  assert.equal(res.key, 'minXp');
  assert.equal(checkConfig({ maxXp: 10 }, DEFAULTS).ok, false);
  assert.deepEqual(checkConfig({ minXp: 25 }, DEFAULTS), { ok: true, patch: { minXp: 25 } });
});

test('checkConfig accepts every range edge and rejects edge+1', () => {
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    // keep minXp <= maxXp when probing those two keys
    const base = { ...DEFAULTS, minXp: 1, maxXp: 1000 };
    assert.equal(checkConfig({ [key]: min }, base).ok, true, `${key} min`);
    assert.equal(checkConfig({ [key]: max }, base).ok, true, `${key} max`);
    const below = checkConfig({ [key]: min - 1 }, base);
    const above = checkConfig({ [key]: max + 1 }, base);
    assert.equal(below.ok, false, `${key} below`);
    assert.equal(below.key, key);
    assert.equal(above.ok, false, `${key} above`);
    assert.equal(above.key, key);
  }
});

test('checkConfig rejects an unknown curve and non-integers', () => {
  assert.equal(checkConfig({ curve: 'weird' }, DEFAULTS).ok, false);
  assert.equal(checkConfig({ curve: 'flat' }, DEFAULTS).ok, true);
  assert.equal(checkConfig({ cooldownSec: 5.5 }, DEFAULTS).ok, false);
});

test('/leveling config stores the values and replies ephemeral', async () => {
  const i = await run({ sub: 'config', options: { curve: 'flat', min_xp: 10, max_xp: 12 } });
  assert.equal(last(i).flags, 64);
  assert.equal(last(i).content, t('en', 'leveling.config.saved'));
  const cfg = await raw();
  assert.equal(cfg.curve, 'flat');
  assert.equal(cfg.minXp, 10);
  assert.equal(cfg.maxXp, 12);
  assert.equal(cfg.cooldownSec, undefined, 'a key that was not given is not written');
});

test('/leveling config stores the voice and reaction options', async () => {
  await run({
    sub: 'config',
    options: {
      voice: true, voice_xp: 7, voice_min_members: 3, reactions: true, reaction_xp: 4, reaction_cooldown: 120,
    },
  });
  const cfg = await readConfig(db, G);
  assert.equal(cfg.voiceEnabled, true);
  assert.equal(cfg.voiceXp, 7);
  assert.equal(cfg.voiceMinMembers, 3);
  assert.equal(cfg.reactionEnabled, true);
  assert.equal(cfg.reactionXp, 4);
  assert.equal(cfg.reactionCooldownSec, 120);
});

test('/leveling config with an invalid combination replies with the error and stores nothing', async () => {
  let i = await run({ sub: 'config', options: { min_xp: 30, max_xp: 20 } });
  assert.equal(last(i).content, t('en', 'leveling.config.min_gt_max'));
  assert.notEqual(last(i).content, 'leveling.config.min_gt_max');
  assert.deepEqual(await raw(), {});

  i = await run({ sub: 'config', options: { cooldown: 1 } });
  assert.match(last(i).content, /5/);
  assert.match(last(i).content, /3600/);
  assert.deepEqual(await raw(), {});

  // minXp alone above the saved maxXp is also refused
  await setFeature(db, G, 'leveling', { config: { maxXp: 20 } });
  i = await run({ sub: 'config', options: { min_xp: 40 } });
  assert.equal(last(i).content, t('en', 'leveling.config.min_gt_max'));
  assert.deepEqual(await raw(), { maxXp: 20 });
});

test('a non-manager is refused and nothing is stored', async () => {
  const i = await run({ sub: 'config', options: { curve: 'flat' }, manage: false });
  assert.equal(last(i).content, t('en', 'common.notAllowed'));
  assert.deepEqual(await raw(), {});
});

test('/leveling status shows the saved values and works while off', async () => {
  await setFeature(db, G, 'leveling', { config: { curve: 'flat', minXp: 11, maxXp: 13, cooldownSec: 90 } });
  const i = await run({ sub: 'status' });
  const text = last(i).content;
  assert.equal(last(i).flags, 64);
  assert.match(text, /Off/);
  assert.match(text, /flat/);
  assert.match(text, /11/);
  assert.match(text, /13/);
  assert.match(text, /90/);
});

test('the config subcommand lists its options', () => {
  const data = cmd.data.toJSON();
  const config = data.options.find((o) => o.name === 'config');
  assert.deepEqual(config.options.map((o) => o.name), [
    'curve', 'min_xp', 'max_xp', 'cooldown', 'voice', 'voice_xp', 'voice_min_members',
    'reactions', 'reaction_xp', 'reaction_cooldown',
  ]);
});
