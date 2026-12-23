/**
 * Sessions: opaque random tokens, stored only as their SHA-256 hash. The browser holds the token in
 * an HttpOnly `__Host-` cookie. A session lasts a fixed SESSION_DAYS from sign-in and can be revoked
 * one device at a time.
 *
 * The three Barefoot apps share the sessions table. The app's name is part of what is hashed, so a
 * token of another app's session, wherever it was taken from, names no session here. The session
 * names its app too, and one that names another is not accepted either.
 *
 * Ending a session deletes its row and leaves the cookie, which then names nothing: a response that
 * cleared it could arrive after another tab had signed in, and would clear that newer session's
 * cookie instead (auth.ts, at the top).
 */
import type { Env } from "./env";
import { randomToken, sha256Base64Url } from "./encoding";
import { hostCookie, readCookie } from "./http";

export const SESSION_COOKIE = "__Host-planner_session";
/** One that names no app is taken as this app's when it is used here, and named then: only a token made here finds it. */
export const SESSION_APP = "planner";
export const SESSION_DAYS = 90;
const DAY_MS = 86_400_000;
/** Linking a sign-in method and deleting the account need a sign-in no older than this. */
export const FRESH_SIGN_IN_MS = 600_000;
/** last_seen_at is written at most this often, to keep reads from turning into writes. */
const LAST_SEEN_RESOLUTION_MS = 3_600_000;

export interface Session {
  readonly id: string;
  readonly userId: string;
  readonly signedInAt: number;
}

export const isFresh = (session: Session, now: number): boolean => now - session.signedInAt <= FRESH_SIGN_IN_MS;

const tokenHash = (token: string): Promise<string> => sha256Base64Url(`planner:session:${token}`);

const sessionCookie = (token: string): string => hostCookie(SESSION_COOKIE, token, { maxAgeSeconds: SESSION_DAYS * 86_400, sameSite: "Lax" });

interface SessionRow {
  id: string;
  user_id: string;
  app: string | null;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
}

export async function createSession(env: Env, userId: string, now: number): Promise<{ session: Session; cookie: string }> {
  const token = randomToken(32);
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, token_hash, app, client, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, 'web', ?, ?, ?)",
  )
    .bind(id, userId, await tokenHash(token), SESSION_APP, now, now, now + SESSION_DAYS * DAY_MS)
    .run();
  return { session: { id, userId, signedInAt: now }, cookie: sessionCookie(token) };
}

/**
 * Puts a new session in the place of the one with id `old`, in one transaction, so that there are
 * never two. Null when `old` has ended meanwhile: a session that was ended stays ended.
 */
export async function replaceSession(env: Env, old: string, userId: string, now: number): Promise<string | null> {
  const token = randomToken(32);
  const id = crypto.randomUUID();
  const [made] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, app, client, created_at, last_seen_at, expires_at)
        SELECT ?1, user_id, ?2, app, client, ?3, ?3, ?4 FROM sessions WHERE id = ?5 AND user_id = ?6 AND expires_at > ?3`,
    ).bind(id, await tokenHash(token), now, now + SESSION_DAYS * DAY_MS, old, userId),
    env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(old),
  ]);
  return made!.meta.changes === 0 ? null : sessionCookie(token);
}

/**
 * The session the request's cookie names, or null when there is none, it was ended, or it has
 * expired. A caller answers null as signed out and never clears the cookie: by the time the answer
 * arrives, the browser may carry a newer one.
 */
export async function currentSession(env: Env, request: Request, now: number): Promise<Session | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (token === null || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = await env.DB.prepare("SELECT id, user_id, app, created_at, expires_at, last_seen_at FROM sessions WHERE token_hash = ? AND (app = ? OR app IS NULL)")
    .bind(await tokenHash(token), SESSION_APP)
    .first<SessionRow>();
  if (row === null) return null;
  if (row.expires_at <= now) {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(row.id).run();
    return null;
  }
  if (row.app === null) await env.DB.prepare("UPDATE sessions SET app = ? WHERE id = ? AND app IS NULL").bind(SESSION_APP, row.id).run();
  if (now - row.last_seen_at >= LAST_SEEN_RESOLUTION_MS) {
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").bind(now, row.id).run();
  }
  return { id: row.id, userId: row.user_id, signedInAt: row.created_at };
}
