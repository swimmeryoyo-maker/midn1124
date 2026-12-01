import { formatTwIso } from './time';

export interface UserProfile {
  username: string;
  displayName: string;
  avatar: string;
}

export type UserProfileMap = Record<string, { displayName: string; avatar: string }>;

export const MAX_DISPLAY_NAME_LENGTH = 24;
export const MAX_AVATAR_DATA_URL_LENGTH = 160_000;

let profileSchemaPromise: Promise<void> | null = null;

/**
 * Ensures `user_profiles` exists in D1 even if migration 0003 has not been
 * manually applied to remote D1 yet.
 */
export function ensureProfileSchema(db: D1Database): Promise<void> {
  if (!profileSchemaPromise) {
    profileSchemaPromise = db
      .prepare(
        `CREATE TABLE IF NOT EXISTS user_profiles (
          username TEXT PRIMARY KEY,
          display_name TEXT NOT NULL DEFAULT '',
          avatar TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        )`
      )
      .run()
      .then(() => undefined)
      .catch((err) => {
        profileSchemaPromise = null;
        throw err;
      });
  }
  return profileSchemaPromise;
}

export async function getAllUserProfiles(db: D1Database): Promise<UserProfileMap> {
  await ensureProfileSchema(db);
  const { results } = await db
    .prepare('SELECT username, display_name, avatar FROM user_profiles')
    .all<{ username: string; display_name: string; avatar: string }>();

  const map: UserProfileMap = {};
  for (const row of results) {
    map[row.username] = {
      displayName: (row.display_name || '').trim() || row.username,
      avatar: row.avatar || '',
    };
  }
  return map;
}

export async function getUserProfile(db: D1Database, username: string): Promise<UserProfile> {
  await ensureProfileSchema(db);
  const row = await db
    .prepare('SELECT username, display_name, avatar FROM user_profiles WHERE username = ?')
    .bind(username)
    .first<{ username: string; display_name: string; avatar: string }>();

  return {
    username,
    displayName: (row?.display_name || '').trim() || username,
    avatar: row?.avatar || '',
  };
}

export async function upsertUserProfile(
  db: D1Database,
  username: string,
  displayName: string,
  avatar: string
): Promise<UserProfile> {
  await ensureProfileSchema(db);
  const cleanName = displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
  const cleanAvatar = avatar.trim();
  const now = formatTwIso();

  await db
    .prepare(
      `INSERT INTO user_profiles (username, display_name, avatar, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(username) DO UPDATE SET
         display_name = excluded.display_name,
         avatar = excluded.avatar,
         updated_at = excluded.updated_at`
    )
    .bind(username, cleanName, cleanAvatar, now)
    .run();

  return {
    username,
    displayName: cleanName || username,
    avatar: cleanAvatar,
  };
}

export async function deleteUserProfile(db: D1Database, username: string): Promise<void> {
  try {
    await ensureProfileSchema(db);
    await db.prepare('DELETE FROM user_profiles WHERE username = ?').bind(username).run();
  } catch {
    // ignore cleanup error
  }
}
