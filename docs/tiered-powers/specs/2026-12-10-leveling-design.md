# Leveling with role rewards (Phase 4, event group): design

Branch `phase-4`. Status: draft for approval, nothing built. Items marked **(my call)** are the author's guesses, not decisions by the owner.

## Intent
Members earn XP by being active, climb levels, and get Discord roles at levels the admins choose. The roles are the perks: admins give those roles access to channels or permissions in Discord itself. The feel is Mee6, but free, inside the same bot as moderation, and with level-up messages that use the existing embed system. The owner compared Mee6, Arcane and Tatsu docs (2026-12-10) and took three Arcane ideas on top of Mee6's basics.

## Goals
- XP from text messages, voice time and reactions, plus manual give/remove by admins.
- Level curve the admin can pick: linear, exponential or flat.
- Random XP per message between an admin-set minimum and maximum.
- Role rewards: level -> role. An admin setting chooses **stack** (keep every reward role reached, the default) or **replace** (keep only the highest one reached).
- Level-up message: plain text or a named embed (`{embed:name}`), customisable, with a destination (the channel where the member levelled up, a chosen channel, or off).
- `/rank` (a card with level, XP, progress, position) and `/leaderboard`.
- Controls: no-XP channels and roles, XP multipliers, reset one member or everyone.
- Same conventions as every feature: own key `leveling`, off until `/leveling enable`, setup replies ephemeral, Manage Server or the bot manager role, all strings in en, fr and ar, a new migration (next number is 012).

## Non-goals
- Cross-server (global) XP, currencies, shops, reputation (Tatsu-style).
- Prestige or season resets. **(my call)**
- Replaying XP for activity while the bot was offline.
- Importing data from Mee6 or other bots. **(my call)**

## Anti-goals
- Roles granted wrongly: a reward must never give a role the bot cannot or should not give (above the bot, managed, or with staff permissions), the same safety rule reaction roles use.
- Members farming XP by spam, by sitting alone or muted in voice, or by repeated reactions.
- A reset or XP removal that quietly leaves stale reward roles behind.

## Decided by the owner
- XP sources: text, voice, reactions, manual give/remove.
- Reward roles stack by default; the admin can switch to replace.
- Level curve choice (linear, exponential, flat); random min-max XP per message; reaction XP with a 5 minute cooldown.
- Level-up message uses embeds or normal text, customisable.
- `/rank`, `/leaderboard`, no-XP channels and roles, XP multipliers, reset one or all.

## Constraints from the codebase
- A feature lives in `src/features/leveling/` with `index.js` exporting `commands`, `events`, `jobs`, `housekeeping`, registered in `src/modules.js` and `FEATURES` in `src/core/registry.js`; enable/disable via `src/core/toggle.js`; checks via `src/core/guard.js`.
- Message XP hooks `MessageCreate` like the autoresponder: skip bots, webhooks and DMs, and wait for the auto-mod outcome (`awaitOutcome` in `src/core/message-outcome.js`) so a message auto-mod acted on earns nothing. **(my call)**
- Voice XP uses the shared scheduler's housekeeping tick (every 30 s). The `GuildVoiceStates` intent is already on. Reaction XP needs `GuildMessageReactions` (already on, with `Partials.Reaction`).
- Level-up embeds reuse `getEmbed` and `buildEmbedPayload` from the embeds feature; text uses `src/core/placeholders.js`.
- Voice or reaction state must survive restarts sensibly; in-memory-only counters are acceptable only where the loss is harmless. **(my call)**
- `npm test` hits a real database; tests are required.

## Behaviour (my call unless stated above)
- Message XP: default 15-25 XP at most once per 60 s per member. Admin sets min, max and cooldown.
- Voice XP: awarded on the scheduler tick to members who are in a voice channel, not bots, not muted or deafened, with at least one other human present (admin-set minimum). Default 10 XP per minute. A cap on XP per hour or anti-AFK reduction is a stretch, not v1.
- Reaction XP: default 5 XP, 5 minute cooldown per member; a reaction on the member's own message or from a bot earns nothing; removing a reaction takes nothing back.
- Curve: three admin-selectable curves. Default is the Mee6-like quadratic. The exact formulas are left to the builder, with these properties: XP needed grows with level for linear and exponential, stays constant per level for flat; level is always computed from total XP, never stored separately without a check.
- Multipliers: per role or per channel, factor 0.1 to 10; if several apply the highest wins (no compounding). Applied to message, voice and reaction XP, not to manual XP.
- No-XP channels and roles: no XP from any source in those channels, or for members holding those roles.
- Reward roles: up to 25 level-to-role pairs per server. On level change in either direction (including manual removal and reset), the member's reward roles are recomputed: stack keeps all rewards at or below the level, replace keeps only the highest. Switching the setting does not touch members until their next level change, except `/leveling rewards sync` re-applies for everyone. **(my call)**
- Level-up message: default is a short text in the channel where the member was active; the admin can set a destination channel, off, custom text, or `{embed:name}`. Placeholders include user, level, xp, server (built from `buildVars` plus level and xp).
- `/rank [member]`: an embed card in v1 (level, XP into the level and needed, rank among members). An image card is a later extension. **(my call)**
- `/leaderboard`: top members with paging, 10 per page. **(my call)**
- XP give/remove and reset: reset all needs a Confirm/Cancel button, the same pattern as `/purge channel`; every staff XP change writes one `mod` log line through the `modAction` event. **(my call)**
- Rejoining members keep their XP; leaving does not delete it. **(my call)**

## Small calls added after the builder check (my call)
- The default curve is the exponential or polynomial option tuned to match Mee6's numbers, not a fourth curve.
- Level-up messages for voice and reaction XP go to the configured destination channel; with none set, the message is skipped (no guessing a channel).
- A member who rejoins keeps their XP and gets their reward roles reapplied.
- Several levels gained in one award produce one level-up message and all reward roles in between; XP never drops below 0 on removal; no level cap in v1.

## Left to the builder
Command names and shapes beyond the above, database schema, exact curve formulas, caching, how voice sessions are tracked, i18n wording, the structure of the test suite, and the rollout order of the three XP sources.
