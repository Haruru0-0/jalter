import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { getFeature } from '../../src/db/settings.js';
import { createLevelingCommand } from '../../src/features/leveling/commands.js';
import { FEATURES } from '../../src/core/registry.js';
import { modules } from '../../src/modules.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await db.query('TRUNCATE guild_settings'); });
after(async () => { await db.end?.(); });

const G = 'g1';

function makeInteraction({ sub, manage = true } = {}) {
  const replies = [];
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
    options: { getSubcommand: () => sub },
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

test('registry has the leveling feature', () => {
  const f = FEATURES.find((x) => x.key === 'leveling');
  assert.ok(f);
  assert.equal(f.command, 'leveling');
  assert.equal(f.enableCommand, 'leveling enable');
  assert.ok(f.commands.includes('rank'));
  assert.ok(f.commands.includes('leaderboard'));
});

test('a module registers the leveling command', () => {
  assert.ok(modules.some((m) => (m.commands ?? []).some((c) => c.data.name === 'leveling')));
});

test('migration 012 creates the four tables', async () => {
  const { rows } = await db.query(
    `SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'leveling_%'`);
  const names = rows.map((r) => r.table_name).sort();
  assert.deepEqual(names, ['leveling_exempt', 'leveling_members', 'leveling_multipliers', 'leveling_rewards']);
});

test('/leveling enable turns the feature on', async () => {
  await run({ sub: 'enable' });
  assert.equal((await getFeature(db, G, 'leveling')).enabled, true);
  await run({ sub: 'disable' });
  assert.equal((await getFeature(db, G, 'leveling')).enabled, false);
});

test('/leveling status replies ephemeral', async () => {
  await run({ sub: 'enable' });
  const i = await run({ sub: 'status' });
  assert.equal(i.replies.length, 1);
  assert.ok(i.replies[0].flags);
});
