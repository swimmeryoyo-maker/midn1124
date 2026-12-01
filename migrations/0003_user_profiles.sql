-- StageSync User Profiles (chat display name & avatar)

CREATE TABLE IF NOT EXISTS user_profiles (
  username TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
