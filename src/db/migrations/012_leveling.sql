CREATE TABLE leveling_members (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  xp BIGINT NOT NULL DEFAULT 0,
  last_text_at TIMESTAMPTZ,
  last_reaction_at TIMESTAMPTZ,
  last_voice_at TIMESTAMPTZ,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX leveling_members_rank ON leveling_members (guild_id, xp DESC);

CREATE TABLE leveling_rewards (
  guild_id TEXT NOT NULL,
  level INT NOT NULL,
  role_id TEXT NOT NULL,
  PRIMARY KEY (guild_id, level)
);

CREATE TABLE leveling_exempt (
  guild_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'role')),
  target_id TEXT NOT NULL,
  PRIMARY KEY (guild_id, kind, target_id)
);

CREATE TABLE leveling_multipliers (
  guild_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'role')),
  target_id TEXT NOT NULL,
  factor NUMERIC NOT NULL,
  PRIMARY KEY (guild_id, kind, target_id)
);
