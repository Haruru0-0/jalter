import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from '../helpers/db.js';
import { resetDb } from '../../src/db/index.js';
import { setFeature } from '../../src/db/settings.js';
import { t } from '../../src/i18n/index.js';
import { collectModules, routeInteraction } from '../../src/core/loader.js';
import * as leveling from '../../src/features/leveling/index.js';
import { createLevelingCommand } from '../../src/features/leveling/commands.js';
import { logLeveling } from '../../src/features/leveling/log.js';
import { syncMembers, syncAll } from '../../src/features/leveling/rewards.js';
import { getMember, setXp, setReward, resetGuild } from '../../src/features/leveling/store.js';
import { fakeDiscordMember, heldRoles } from '../helpers/discord-member.js';

let db;
before(async () => { db = await testDb(); });
beforeEach(async () => { await resetDb(db); });
after(async () => { await db.end?.(); });

const G = 'g1';
const registry = collectModules([leveling]);

// Feature on with the flat curve (level L = 300 * L XP), r5 at level 1, a mod-log channel that records.
async function world({ members = [], enabled = true } = {}) {
  await setFeature(db, G, 'leveling', { enabled, config: { curve: 'flat' } });
  await setFeature(db, G, 'logging', { enabled: true, config: { channels: { mod: 'logch' } } });
  await setReward(db, G, 1, 'r5');
  const logs = [];
  const sends = [];
  const channel = {
    id: 'logch',
    isTextBased: () => true,
    send: async (p) => { logs.push(p.embeds[0]); return { id: 'm', channelId: 'logch' }; },
  };
  const ctx = {
    db,
    client: { channels: { fetch: async (id) => { sends.push(id); return channel; } } },
  };
  const guild = {
    id: G,
    ownerId: 'owner',
    members: { me: { roles: { highest: { position: 10 } }, permissions: { has: () => true } } },
    roles: { cache: new Map([['r5', { id: 'r5', position: 1, managed: false, permissions: { has: () => false } }]]) },
  };
  const made = {};
  const me = guild.members.me;
  for (const [id, held] of members) {
    made[id] = fakeDiscordMember({ id: G, members: {} }, { id, held });
  }
  guild.members = {
    me,
    fetch: async ({ user }) => {
      if (!made[user]) throw new Error('Unknown Member');
      return made[user].snapshot();
    },
  };
  return { ctx, guild, logs, sends, members: made };
}

function base(w, { userId = 'admin', manage = true } = {}) {
  const out = { replies: [], updates: [], edits: [], deferred: 0 };
  const interaction = {
    guildId: G,
    guild: w.guild,
    user: { id: userId },
    member: {
      id: userId,
      guild: { id: G },
      permissions: { has: () => manage },
      roles: { cache: new Map(), highest: { position: 8 } },
    },
    inGuild: () => true,
    isAutocomplete: () => false,
    reply: async (p) => { out.replies.push(p); },
    update: async (p) => { out.updates.push(p); },
    editReply: async (p) => { out.edits.push(p); },
    deferUpdate: async () => { out.deferred += 1; },
  };
  return { interaction, out };
}

async function run(w, sub, { group = null, options = {}, onReply, ...who } = {}) {
  const { interaction, out } = base(w, who);
  const get = (n) => options[n] ?? null;
  interaction.options = {
    getSubcommandGroup: () => group,
    getSubcommand: () => sub,
    getInteger: get,
    getUser: get,
  };
  if (onReply) {
    const reply = interaction.reply;
    interaction.reply = async (p) => { onReply(); return reply(p); };
  }
  await createLevelingCommand().execute(interaction, w.ctx);
  return out;
}

const xp = (w, sub, member, amount, extra = {}) =>
  run(w, sub, { group: 'xp', options: { member: { id: member }, amount }, ...extra });

async function press(w, customId, who = {}) {
  const { interaction, out } = base(w, who);
  Object.assign(interaction, {
    customId,
    isButton: () => true,
    isChatInputCommand: () => false,
    isContextMenuCommand: () => false,
  });
  await routeInteraction(interaction, w.ctx, registry);
  return out;
}

async function askReset(w, who) {
  const out = await run(w, 'reset', who);
  const [ok, no] = out.replies[0].components[0].toJSON().components.map((c) => c.custom_id);
  return { out, ok, no };
}

const xpOf = async (id) => (await getMember(db, G, id))?.xp ?? null;
const field = (embed, name) => embed.fields.find((f) => f.name === name)?.value;

test('give adds exactly the amount even with a multiplier, syncs roles and writes one log line', async () => {
  const w = await world({ members: [['u1', []]] });
  await db.query(
    `INSERT INTO leveling_multipliers (guild_id, kind, target_id, factor) VALUES ($1, 'role', 'boost', 3)`, [G],
  );
  const out = await xp(w, 'give', 'u1', 500);
  assert.equal(await xpOf('u1'), 500);
  assert.equal(out.replies.length, 1);
  assert.equal(out.replies[0].flags, 64);
  assert.equal(out.replies[0].content, 'Gave 500 XP to <@u1>. They now have 500 XP.');
  assert.deepEqual(out.replies[0].allowedMentions, { parse: [] });
  assert.deepEqual(heldRoles(w.members.u1), ['r5']);
  // Only the mod log was written to: no level-up message.
  assert.deepEqual(w.sends, ['logch']);
  assert.equal(w.logs.length, 1);
  assert.equal(w.logs[0].title, 'Leveling: xp give');
  assert.equal(field(w.logs[0], 'Moderator'), '<@admin>');
  assert.equal(field(w.logs[0], 'Member'), '<@u1>');
  assert.equal(w.logs[0].fields.at(-1).value, '0 XP → 500 XP');
});

test('remove below zero leaves 0, removes the reward role and writes one log line', async () => {
  const w = await world({ members: [['u1', ['r5', 'other']]] });
  await setXp(db, G, 'u1', 400);
  const out = await xp(w, 'remove', 'u1', 1000);
  assert.equal(await xpOf('u1'), 0);
  assert.equal(out.replies[0].content, 'Removed 1000 XP from <@u1>. They now have 0 XP.');
  assert.deepEqual(heldRoles(w.members.u1), ['other']);
  assert.equal(w.logs.length, 1);
  assert.equal(w.logs[0].title, 'Leveling: xp remove');
  assert.equal(w.logs[0].fields.at(-1).value, '400 XP → 0 XP');
});

test('set writes the value, both up and down to 0, with one log line each', async () => {
  const w = await world({ members: [['u1', []]] });
  await setXp(db, G, 'u1', 50);
  const out = await xp(w, 'set', 'u1', 900);
  assert.equal(await xpOf('u1'), 900);
  assert.equal(out.replies[0].content, '<@u1> now has 900 XP.');
  assert.deepEqual(heldRoles(w.members.u1), ['r5']);
  assert.equal(w.logs.length, 1);
  assert.equal(w.logs[0].fields.at(-1).value, '50 XP → 900 XP');
  await xp(w, 'set', 'u1', 0);
  assert.equal(await xpOf('u1'), 0);
  assert.deepEqual(heldRoles(w.members.u1), []);
  assert.equal(w.logs.length, 2);
});

test('reset of one member returns them to level 0, replies first, syncs roles and logs once', async () => {
  const w = await world({ members: [['u1', ['r5', 'other']], ['u2', ['r5']]] });
  await setXp(db, G, 'u1', 900);
  await setXp(db, G, 'u2', 900);
  let callsAtReply;
  const out = await run(w, 'reset', {
    options: { member: { id: 'u1' } },
    onReply: () => { callsAtReply = w.members.u1.calls.length; },
  });
  assert.equal(callsAtReply, 0);
  assert.equal(await xpOf('u1'), 0);
  assert.equal(await xpOf('u2'), 900);
  assert.deepEqual(heldRoles(w.members.u1), ['other']);
  assert.deepEqual(heldRoles(w.members.u2), ['r5']);
  assert.equal(out.replies[0].content, '<@u1> was reset to 0 XP.');
  assert.equal(out.replies[0].components, undefined);
  assert.equal(w.logs.length, 1);
  assert.equal(w.logs[0].title, 'Leveling: reset');
  assert.equal(w.logs[0].fields.at(-1).value, '900 XP → 0 XP');
});

test('reset of everyone asks first and changes nothing until Confirm', async () => {
  const w = await world({ members: [['u1', ['r5']]] });
  await setXp(db, G, 'u1', 900);
  const { out, ok, no } = await askReset(w);
  assert.equal(out.replies[0].flags, 64);
  assert.equal(out.replies[0].content, t('en', 'leveling.reset.warning'));
  assert.match(ok, /^leveling:ok:admin:\d+$/);
  assert.match(no, /^leveling:no:admin:\d+$/);
  assert.equal(await xpOf('u1'), 900);
  assert.deepEqual(heldRoles(w.members.u1), ['r5']);
  assert.equal(w.logs.length, 0);
});

test('another manager or a non-manager pressing Confirm is refused', async () => {
  const w = await world({ members: [['u1', ['r5']]] });
  await setXp(db, G, 'u1', 900);
  const { ok } = await askReset(w);
  let out = await press(w, ok, { userId: 'other' });
  assert.equal(out.replies[0].content, t('en', 'leveling.reset.not_yours'));
  assert.equal(out.replies[0].flags, 64);
  out = await press(w, ok, { manage: false });
  assert.equal(out.replies[0].content, t('en', 'common.notAllowed'));
  assert.equal(await xpOf('u1'), 900);
  assert.deepEqual(heldRoles(w.members.u1), ['r5']);
  assert.equal(w.logs.length, 0);
});

test('Cancel changes nothing and removes the buttons', async () => {
  const w = await world({ members: [['u1', ['r5']]] });
  await setXp(db, G, 'u1', 900);
  const { no } = await askReset(w);
  const out = await press(w, no);
  assert.deepEqual(out.updates, [{ content: 'Reset cancelled.', components: [] }]);
  assert.equal(await xpOf('u1'), 900);
  assert.deepEqual(heldRoles(w.members.u1), ['r5']);
  assert.equal(w.logs.length, 0);
});

test('Confirm after 2 minutes changes nothing', async () => {
  const w = await world();
  await setXp(db, G, 'u1', 900);
  const out = await press(w, `leveling:ok:admin:${Date.now() - 121_000}`);
  assert.deepEqual(out.updates, [{ content: t('en', 'leveling.reset.expired'), components: [] }]);
  assert.equal(await xpOf('u1'), 900);
});

test('Confirm resets this guild only, syncs the members who had XP and logs once', async () => {
  const w = await world({ members: [['u1', ['r5']], ['u2', ['r5', 'other']]] });
  await setXp(db, G, 'u1', 900);
  await setXp(db, G, 'u2', 600);
  await setXp(db, G, 'left', 600); // no longer in the server
  await setXp(db, 'g2', 'u1', 700);
  const { ok } = await askReset(w);
  const out = await press(w, ok);
  assert.equal(await xpOf('u1'), 0);
  assert.equal(await xpOf('u2'), 0);
  assert.equal(await xpOf('left'), 0);
  assert.equal((await getMember(db, 'g2', 'u1')).xp, 700);
  assert.deepEqual(heldRoles(w.members.u1), []);
  assert.deepEqual(heldRoles(w.members.u2), ['other']);
  assert.equal(out.updates.length, 1);
  assert.equal(out.updates[0].content, t('en', 'leveling.reset.done', { count: 3 }));
  assert.deepEqual(out.updates[0].components, []);
  assert.equal(out.edits.length, 1);
  assert.equal(out.edits[0].content, [
    t('en', 'leveling.reset.done', { count: 3 }),
    t('en', 'leveling.rewards.sync.done', { count: 3, added: 0, removed: 2, skipped: 0 }),
  ].join('\n'));
  assert.equal(w.logs.length, 1);
  assert.equal(w.logs[0].title, 'Leveling: reset all');
  assert.equal(field(w.logs[0], 'Member'), undefined);
  assert.equal(w.logs[0].fields.at(-1).value, '3 members reset');
});

test('resetGuild returns the ids it reset; syncMembers paces between members', async () => {
  const w = await world({ members: [['u1', ['r5']], ['u2', ['r5']], ['u3', []]] });
  await setXp(db, G, 'u1', 1);
  await setXp(db, G, 'u2', 1);
  assert.deepEqual((await resetGuild(db, G)).sort(), ['u1', 'u2']);
  const waits = [];
  const totals = await syncMembers(w.ctx, w.guild, ['u1', 'u2', 'u3'], { sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual(waits, [500, 500]);
  assert.deepEqual(totals, { members: 3, added: 0, removed: 2, skipped: 0 });
});

test('a non-manager cannot give, remove, set or reset', async () => {
  const w = await world();
  await setXp(db, G, 'u1', 100);
  for (const [sub, group] of [['give', 'xp'], ['remove', 'xp'], ['set', 'xp'], ['reset', null]]) {
    const out = await run(w, sub, { group, manage: false, options: { member: { id: 'u1' }, amount: 5 } });
    assert.equal(out.replies[0].content, t('en', 'common.notAllowed'), sub);
  }
  assert.equal(await xpOf('u1'), 100);
  assert.equal(w.logs.length, 0);
});

test('manual XP and reset are refused while the feature is off', async () => {
  const w = await world({ enabled: false });
  await setXp(db, G, 'u1', 100);
  for (const [sub, group] of [['give', 'xp'], ['reset', null]]) {
    const out = await run(w, sub, { group, options: { member: { id: 'u1' }, amount: 5 } });
    assert.equal(out.replies[0].content, t('en', 'common.featureOff', { command: '/leveling enable' }), sub);
  }
  assert.equal(await xpOf('u1'), 100);
});

test('logLeveling never throws', async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    await logLeveling({ db }, { id: G }, 'en', { action: 'reset', actorId: 'a' }, {
      sendLog: async () => { throw new Error('boom'); },
    });
  } finally { console.warn = warn; }
});

test('the command declares xp and reset with their limits and stays within Discord limits', () => {
  const json = createLevelingCommand().data.toJSON();
  const group = json.options.find((o) => o.name === 'xp');
  assert.equal(group.type, 2);
  assert.deepEqual(group.options.map((o) => o.name), ['give', 'remove', 'set']);
  const limits = group.options.map((s) => [s.options[1].name, s.options[1].min_value, s.options[1].max_value]);
  assert.deepEqual(limits, [['amount', 1, 1_000_000], ['amount', 1, 1_000_000], ['amount', 0, 10_000_000]]);
  for (const s of group.options) {
    assert.deepEqual(s.options.map((o) => [o.name, o.required]), [['member', true], ['amount', true]]);
  }
  const reset = json.options.find((o) => o.name === 'reset');
  assert.deepEqual(reset.options.map((o) => [o.name, o.required]), [['member', false]]);
  assert.ok(json.options.length <= 25);
  let chars = 0;
  const count = (o) => {
    chars += (o.name?.length ?? 0) + (o.description?.length ?? 0);
    for (const c of o.choices ?? []) chars += c.name.length + String(c.value).length;
    (o.options ?? []).forEach(count);
  };
  count(json);
  assert.ok(chars <= 8000, `command is ${chars} characters`);
});

for (const scope of ['member', 'everyone']) {
  test(`a role removal that fails during a reset of ${scope} is repaired by rewards sync`, async () => {
    const w = await world({ members: [['u1', ['r5']]] });
    await setXp(db, G, 'u1', 900);
    w.members.u1.failOn.add('delete');
    const warn = console.warn;
    console.warn = () => {};
    try {
      if (scope === 'member') await run(w, 'reset', { options: { member: { id: 'u1' } } });
      else await press(w, (await askReset(w)).ok);
    } finally { console.warn = warn; }
    assert.deepEqual(heldRoles(w.members.u1), ['r5']);
    w.members.u1.failOn.clear();
    const totals = await syncAll(w.ctx, w.guild);
    assert.equal(totals.removed, 1);
    assert.deepEqual(heldRoles(w.members.u1), []);
  });
}

test('a double Confirm resets and logs once', async () => {
  const w = await world({ members: [['u1', ['r5']]] });
  await setXp(db, G, 'u1', 900);
  const { ok } = await askReset(w);
  const both = await Promise.all([press(w, ok), press(w, ok)]);
  assert.equal(w.logs.length, 1);
  assert.equal(both[0].updates.length + both[1].updates.length, 1);
  assert.equal(both[0].deferred + both[1].deferred, 1);
  const late = await press(w, ok);
  assert.equal(late.deferred, 1);
  assert.deepEqual(late.updates, []);
  assert.equal(w.logs.length, 1);
});

test('Confirm after Cancel changes nothing', async () => {
  const w = await world({ members: [['u1', ['r5']]] });
  await setXp(db, G, 'u1', 900);
  const { ok, no } = await askReset(w);
  await press(w, no);
  const out = await press(w, ok);
  assert.equal(out.deferred, 1);
  assert.deepEqual(out.updates, []);
  assert.equal(await xpOf('u1'), 900);
  assert.deepEqual(heldRoles(w.members.u1), ['r5']);
  assert.equal(w.logs.length, 0);
});

test('a Confirm whose reset failed can be pressed again', async () => {
  const w = await world({ members: [['u1', ['r5']]] });
  await setXp(db, G, 'u1', 900);
  const { ok } = await askReset(w);
  let failing = true;
  w.ctx.db = {
    query: (sql, params) => {
      if (failing && sql.startsWith('UPDATE leveling_members SET xp = 0')) {
        failing = false;
        return Promise.reject(new Error('db down'));
      }
      return db.query(sql, params);
    },
  };
  const error = console.error;
  console.error = () => {};
  let out;
  try { out = await press(w, ok); } finally { console.error = error; }
  assert.equal(out.replies[0].content, t('en', 'common.error'));
  assert.equal(await xpOf('u1'), 900);
  await press(w, ok);
  assert.equal(await xpOf('u1'), 0);
  assert.equal(w.logs.length, 1);
});

test('give, remove and set refuse a bot account', async () => {
  const w = await world();
  await setXp(db, G, 'bot', 100);
  for (const sub of ['give', 'remove', 'set']) {
    const out = await run(w, sub, { group: 'xp', options: { member: { id: 'bot', bot: true }, amount: 5 } });
    assert.equal(out.replies[0].content, 'Bots do not have XP.', sub);
    assert.equal(out.replies[0].flags, 64);
  }
  assert.equal(await xpOf('bot'), 100);
  assert.equal(w.logs.length, 0);
});
