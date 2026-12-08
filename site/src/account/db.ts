// Every query of the accounts database (binding USERS, migrations-users/). Each goes by a primary key or a unique index:
// the plans are checked in src/account/account.test.mjs (EXPLAIN QUERY PLAN over every statement in SQL). Nothing here
// touches the content database (DB).

import { deleteStatements as passDeletes } from '../passes/db'

export type User = {
  id: string
  email: string
  created_at: number
  locale: string | null
}
export type Session = { id_hash: string; user_id: string; created_at: number; last_seen: number; expires_at: number }
export type StateRow = { kind: string; data: string; updated_at: number }

export const SQL = {
  userById: 'SELECT * FROM users WHERE id = ?1',
  userByEmail: 'SELECT * FROM users WHERE email = ?1',
  // a new person (the address already lower-cased); a second sign-in at the same moment hits the UNIQUE email and reads back
  insertUser: 'INSERT INTO users (id, email, created_at, locale) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(email) DO NOTHING',
  setLocale: 'UPDATE users SET locale = ?2 WHERE id = ?1',
  deleteUser: 'DELETE FROM users WHERE id = ?1',

  sessionByHash: 'SELECT * FROM sessions WHERE id_hash = ?1',
  insertSession: 'INSERT INTO sessions (id_hash, user_id, created_at, last_seen, expires_at) VALUES (?1, ?2, ?3, ?3, ?4)',
  touchSession: 'UPDATE sessions SET last_seen = ?2, expires_at = ?3 WHERE id_hash = ?1',
  deleteSession: 'DELETE FROM sessions WHERE id_hash = ?1',
  deleteExpiredSessions: 'DELETE FROM sessions WHERE user_id = ?1 AND expires_at < ?2',
  deleteUserSessions: 'DELETE FROM sessions WHERE user_id = ?1',
  // the export: every signed-in browser of the person, when it signed in and was last seen (never the hashes)
  userSessions: 'SELECT id_hash, created_at, last_seen, expires_at FROM sessions WHERE user_id = ?1 LIMIT 500',

  stateAll: 'SELECT kind, data, updated_at FROM user_state WHERE user_id = ?1',
  stateStamps: 'SELECT kind, updated_at FROM user_state WHERE user_id = ?1',
  stateKinds: 'SELECT kind, data, updated_at FROM user_state WHERE user_id = ?1 AND kind IN (SELECT value FROM json_each(?2))',
  putState:
    'INSERT INTO user_state (user_id, kind, data, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
  deleteUserState: 'DELETE FROM user_state WHERE user_id = ?1',

  // Study a subject (/learn): progress per person, course and step
  progressOfPath: 'SELECT path, item, state, pos, updated_at FROM learn_progress WHERE user_id = ?1 AND path = ?2 LIMIT 1000',
  progressAll: 'SELECT path, item, state, pos, updated_at FROM learn_progress WHERE user_id = ?1 LIMIT 5000',
  putProgress:
    'INSERT INTO learn_progress (user_id, path, item, state, pos, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(user_id, path, item) DO UPDATE SET state = excluded.state, pos = excluded.pos, updated_at = excluded.updated_at',
  deleteUserProgress: 'DELETE FROM learn_progress WHERE user_id = ?1',
} as const

export const userById = (db: D1Database, id: string) => db.prepare(SQL.userById).bind(id).first<User>()
export const userByEmail = (db: D1Database, email: string) => db.prepare(SQL.userByEmail).bind(email).first<User>()

/** The person with this address, created when new. `created` = this call made the row. */
export async function findOrCreateUser(db: D1Database, email: string, locale: string, id: string, now: number): Promise<{ user: User; created: boolean }> {
  const old = await userByEmail(db, email)
  if (old) return { user: old, created: false }
  await db.prepare(SQL.insertUser).bind(id, email, now, locale).run()
  const user = await userByEmail(db, email)
  if (!user) throw new Error('user insert failed')
  return { user, created: user.id === id }
}

export const setLocale = (db: D1Database, id: string, locale: string) => db.prepare(SQL.setLocale).bind(id, locale).run()

export const sessionByHash = (db: D1Database, hash: string) => db.prepare(SQL.sessionByHash).bind(hash).first<Session>()

/** A new session; the person's expired ones go in the same round trip. */
export async function insertSession(db: D1Database, hash: string, userId: string, now: number, expires: number) {
  await db.batch([db.prepare(SQL.deleteExpiredSessions).bind(userId, now), db.prepare(SQL.insertSession).bind(hash, userId, now, expires)])
}
export const touchSession = (db: D1Database, hash: string, now: number, expires: number) => db.prepare(SQL.touchSession).bind(hash, now, expires).run()
export const deleteSession = (db: D1Database, hash: string) => db.prepare(SQL.deleteSession).bind(hash).run()
export const deleteUserSessions = (db: D1Database, userId: string) => db.prepare(SQL.deleteUserSessions).bind(userId).run()
export async function userSessions(db: D1Database, userId: string): Promise<Session[]> {
  return (await db.prepare(SQL.userSessions).bind(userId).all<Session>()).results ?? []
}

/** Everything about one person, in one round trip (one transaction): lists, progress, passes, the invitation and the
 *  invitation rows naming the account (src/passes/db.ts), sessions, the row. */
export async function deleteUser(db: D1Database, userId: string) {
  await db.batch([
    ...passDeletes(db, userId),
    db.prepare(SQL.deleteUserState).bind(userId),
    db.prepare(SQL.deleteUserProgress).bind(userId),
    db.prepare(SQL.deleteUserSessions).bind(userId),
    db.prepare(SQL.deleteUser).bind(userId),
  ])
}

export async function stateRows(db: D1Database, userId: string, kinds?: string[]): Promise<StateRow[]> {
  const r = kinds ? await db.prepare(SQL.stateKinds).bind(userId, JSON.stringify(kinds)).all<StateRow>() : await db.prepare(SQL.stateAll).bind(userId).all<StateRow>()
  return r.results ?? []
}
export async function stateStamps(db: D1Database, userId: string): Promise<Record<string, number>> {
  const r = await db.prepare(SQL.stateStamps).bind(userId).all<{ kind: string; updated_at: number }>()
  return Object.fromEntries((r.results ?? []).map((x) => [x.kind, x.updated_at]))
}
export const putState = (db: D1Database, userId: string, kind: string, data: string, at: number) => db.prepare(SQL.putState).bind(userId, kind, data, at)

export type ProgressRow = { path: string; item: string; state: 'started' | 'done'; pos: number; updated_at: number }
/** A path's progress for one person (or all of it, for the export). */
export async function progressRows(db: D1Database, userId: string, path?: string): Promise<ProgressRow[]> {
  const r = path ? await db.prepare(SQL.progressOfPath).bind(userId, path).all<ProgressRow>() : await db.prepare(SQL.progressAll).bind(userId).all<ProgressRow>()
  return r.results ?? []
}
export const putProgress = (db: D1Database, userId: string, p: Omit<ProgressRow, 'updated_at'>, at: number) =>
  db.prepare(SQL.putProgress).bind(userId, p.path, p.item, p.state, p.pos, at)
