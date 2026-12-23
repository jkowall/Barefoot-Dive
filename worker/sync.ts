/**
 * POST /api/sync: the sync transport. One call pushes a device's outbox and pulls what other
 * devices pushed after the device's cursor.
 *
 * The server stores every pushed record version as it arrived and resolves nothing. Choosing between
 * versions is the job of the merge rules, which run on the device. A push is idempotent: the same
 * version pushed twice is stored once. Every response, a push's included, is a page the client
 * applies (documentation/backend.md, Sync transport).
 *
 * Request:  { deviceId, cursor, changes: [{ kind, id, hlc, deleted, body }] }, body a string or null,
 *           with the account the call is for in the X-Planner-Account header
 * Response: { accepted, cursor, changes: [{ seq, kind, id, hlc, deviceId, deleted, body }], more }
 */
import type { Env } from "./env";
import { error, isSameOrigin, json, readJson } from "./http";
import { currentSession } from "./sessions";
import { authEnabled, mayLookUp, withinLimit, type Deps } from "./auth";
import { parseHlc } from "../src/storage/hlc";
import { ACCOUNT_HEADER, FILLS_ONLY_BYTES, MAX_ACCOUNT_BYTES, MAX_ACCOUNT_MARKS, MAX_AHEAD_MS, MAX_CHANGES_PER_PUSH, MAX_REQUEST_BYTES, PULL_PAGE, PULL_PAGE_BYTES, SMALL_SPARE_BYTES, SYNC_KINDS, TOMBSTONE_KINDS, VERSION_BYTES, maxBodyBytes } from "../src/sync/transport";
import type { PushedChange, Room, SyncKind, SyncPage, SyncRequest, VersionKey } from "../src/sync/transport";

const ID_PATTERN = /^[A-Za-z0-9_:.-]{1,128}$/;
/** Format check only. The one thing the server asks of a stamp is that it is not ahead of its own clock. */
const HLC_PATTERN = /^[0-9A-Za-z:._-]{1,64}$/;

/** What is wrong with a request: a code for its shape, or the one entry that cannot be stored and why. */
export type RequestProblem = string | { readonly entry: VersionKey; readonly reason: "too-large" | "invalid" };

export function syncEnabled(env: Env): boolean {
  return authEnabled(env) && env.SYNC_ENABLED === "true";
}

/** The change as stored, or why it cannot be. */
function readChange(change: Readonly<Record<string, unknown>>): PushedChange | "too-large" | "invalid" {
  const { kind, id, hlc, deleted, body } = change;
  if (typeof kind !== "string" || !(SYNC_KINDS as readonly string[]).includes(kind)) return "invalid";
  if (typeof id !== "string" || !ID_PATTERN.test(id) || typeof hlc !== "string" || !HLC_PATTERN.test(hlc)) return "invalid";
  const key = { kind: kind as SyncKind, id, hlc };
  if (deleted === true) {
    // A tombstone carries no record, and only some kinds have one.
    return (TOMBSTONE_KINDS as readonly string[]).includes(kind) && (body === undefined || body === null) ? { ...key, deleted, body: null } : "invalid";
  }
  // The device serializes its own record. The server stores the string exactly as sent and never
  // parses it, so no value inside can be rounded or reformatted on the way through.
  if (deleted !== false || typeof body !== "string") return "invalid";
  return new TextEncoder().encode(body).length > maxBodyBytes(key.kind) ? "too-large" : { ...key, deleted, body };
}

/** Validates a request; returns the first problem found. */
export function parseSyncRequest(value: unknown): SyncRequest | { readonly problem: RequestProblem } {
  const problem = (code: RequestProblem) => ({ problem: code });
  if (typeof value !== "object" || value === null) return problem("invalid-body");
  const input = value as Record<string, unknown>;
  if (typeof input.deviceId !== "string" || !ID_PATTERN.test(input.deviceId)) return problem("invalid-device");
  if (typeof input.cursor !== "number" || !Number.isSafeInteger(input.cursor) || input.cursor < 0) return problem("invalid-cursor");
  const rawChanges = input.changes ?? [];
  if (!Array.isArray(rawChanges)) return problem("invalid-changes");
  if (rawChanges.length > MAX_CHANGES_PER_PUSH) return problem("too-many-changes");
  const changes: PushedChange[] = [];
  for (const raw of rawChanges as unknown[]) {
    if (typeof raw !== "object" || raw === null) return problem("invalid-change");
    const { kind, id, hlc } = raw as Record<string, unknown>;
    if (typeof kind !== "string" || typeof id !== "string" || typeof hlc !== "string") return problem("invalid-change");
    const change = readChange(raw as Record<string, unknown>);
    if (typeof change === "string") return problem({ entry: { kind, id, hlc }, reason: change });
    changes.push(change);
  }
  return { deviceId: input.deviceId, cursor: input.cursor, changes };
}

interface VersionRow {
  seq: number;
  kind: string;
  record_id: string;
  hlc: string;
  device_id: string;
  deleted: number;
  body: string | null;
}

/**
 * Changes whose key (kind, record ID, clock stamp, device) is already stored with other content.
 * A byte-identical retry is not a conflict. A conflict means the device reused a clock stamp, and
 * the push is refused so the device keeps its change.
 */
async function conflictingVersions(env: Env, userId: string, request: SyncRequest): Promise<VersionKey[]> {
  const { results } = await env.DB.prepare(
    `SELECT stored.kind AS kind, stored.record_id AS id, stored.hlc AS hlc FROM json_each(?2) AS sent
      CROSS JOIN planner_versions AS stored ON stored.user_id = ?1 AND stored.kind = sent.value ->> 'kind' AND stored.record_id = sent.value ->> 'id'
        AND stored.hlc = sent.value ->> 'hlc' AND stored.device_id = ?3
      WHERE stored.deleted IS NOT (sent.value ->> 'deleted') OR stored.body IS NOT (sent.value ->> 'body')`,
  )
    .bind(userId, JSON.stringify(request.changes), request.deviceId)
    .all<{ kind: string; id: string; hlc: string }>();
  return results.map(({ kind, id, hlc }) => ({ kind, id, hlc }));
}

/** Keys that appear more than once in one push with different content. */
function repeatedKeys(request: SyncRequest): VersionKey[] {
  const seen = new Map<string, PushedChange>();
  const conflicts: VersionKey[] = [];
  for (const change of request.changes) {
    const key = JSON.stringify([change.kind, change.id, change.hlc]);
    const earlier = seen.get(key);
    if (earlier === undefined) seen.set(key, change);
    else if (earlier.deleted !== change.deleted || earlier.body !== change.body) conflicts.push({ kind: change.kind, id: change.id, hlc: change.hlc });
  }
  return conflicts;
}

/** Of a push (`sent`), what is no deletion and belongs to no deleted record: what may be stored. */
const LIVE = `sent.value ->> 'deleted' = 0
        AND NOT EXISTS (SELECT 1 FROM planner_versions AS gone
          WHERE gone.user_id = ?1 AND gone.kind = CASE sent.value ->> 'kind' WHEN 'savedPlanState' THEN 'savedPlan' ELSE sent.value ->> 'kind' END
            AND gone.record_id = sent.value ->> 'id' AND gone.deleted = 1)`;

/** The deletions of a push. A record deleted twice in it is deleted once. */
const deletionsOf = (changes: readonly PushedChange[]): string =>
  JSON.stringify([...new Map(changes.filter((change) => change.deleted).map((change) => [`${change.kind} ${change.id}`, change])).values()]);

/** Of a push's deletions (`sent`), the stored versions they remove. */
const REMOVED = `SELECT stored.seq FROM json_each(?2) AS sent CROSS JOIN planner_versions AS stored
                ON stored.user_id = ?1 AND stored.kind = sent.value ->> 'kind' AND stored.record_id = sent.value ->> 'id' AND stored.deleted = 0
              UNION ALL
              SELECT stored.seq FROM json_each(?2) AS sent CROSS JOIN planner_versions AS stored
                ON stored.user_id = ?1 AND stored.kind = CASE sent.value ->> 'kind' WHEN 'savedPlan' THEN 'savedPlanState' END
                  AND stored.record_id = sent.value ->> 'id' AND stored.deleted = 0`;

/** Whether a change says what is in a cylinder, or whether it is in use. One the app cannot have written counts as any other. */
function isAboutFill({ kind, body }: PushedChange): boolean {
  if (kind !== "cylinder" || body === null) return false;
  try {
    const { fields } = JSON.parse(body) as { readonly fields?: { readonly fill?: unknown; readonly archive?: unknown } };
    return fields?.fill !== undefined || fields?.archive !== undefined;
  } catch {
    return false;
  }
}

/** How much the account may hold once this push is stored. */
function limitFor(changes: readonly PushedChange[], limit: number): number {
  const stored = changes.filter((change) => !change.deleted);
  if (stored.some(({ kind }) => kind === "savedPlan")) return limit;
  return limit + SMALL_SPARE_BYTES - (stored.every(isAboutFill) ? 0 : FILLS_ONLY_BYTES);
}

/**
 * Stores a push in one transaction, in a fixed number of statements whatever its size. Each reads the push and
 * looks its entries up by the table's key: CROSS JOIN keeps SQLite, which has no statistics here,
 * from reading everything the account holds for each of them (tested by plan in worker.test.ts).
 *
 * Deletions first. A version of a deleted record that is not itself a deletion, and the state of a
 * deleted saved plan, is taken as sent and not stored, whatever its stamp: a device that had not
 * heard of the deletion would otherwise put the deleted record back here, where every device refuses
 * it and nothing erases it. What was stored of a record before its deletion arrived is removed.
 *
 * A stored key with the same content is left as it is (a retry). A stored key with other content,
 * written by a request racing this one, sets deleted to 2, which the table's CHECK refuses, so the
 * whole batch rolls back and nothing from this push is stored.
 *
 * Of each deleted record one mark stays, also of one the account has nothing of: a device that has not
 * heard of the deletion can still send that record. Marks are not counted as what the account holds, so
 * a deletion always goes through. So that they cannot pile up for ever, an account keeps the newest
 * `marks` of them. Only a device that has not synced since that many deletions could miss one.
 *
 * Triggers count what the account takes up, in the same transaction. When that is past `limit` and
 * more than before, the last statement breaks planner_usage's CHECK, and nothing is stored either.
 */
function storing(env: Env, userId: string, request: SyncRequest, now: number, limit: number, marks: number) {
  const insert = (which: string) => `INSERT INTO planner_versions (user_id, kind, record_id, hlc, device_id, deleted, body, received_at)
      SELECT ?1, sent.value ->> 'kind', sent.value ->> 'id', sent.value ->> 'hlc', ?3, sent.value ->> 'deleted', sent.value ->> 'body', ?4
      FROM json_each(?2) AS sent WHERE ${which} ORDER BY sent.key
      ON CONFLICT (user_id, kind, record_id, hlc, device_id) DO UPDATE SET
        deleted = CASE WHEN excluded.deleted = planner_versions.deleted AND excluded.body IS planner_versions.body THEN planner_versions.deleted ELSE 2 END`;
  const dead = `NOT EXISTS (SELECT 1 FROM planner_versions AS gone
          WHERE gone.user_id = ?1 AND gone.kind = sent.value ->> 'kind' AND gone.record_id = sent.value ->> 'id' AND gone.deleted = 1)`;
  const deletions = deletionsOf(request.changes);
  return [
    env.DB.prepare("INSERT INTO planner_usage (user_id, bytes) VALUES (?, 0) ON CONFLICT (user_id) DO UPDATE SET previous = bytes").bind(userId),
    ...(request.changes.some((change) => change.deleted) ? [env.DB.prepare(insert(dead)).bind(userId, deletions, request.deviceId, now)] : []),
    env.DB.prepare(insert(LIVE)).bind(userId, JSON.stringify(request.changes), request.deviceId, now),
    ...(request.changes.some((change) => change.deleted)
      ? [
          env.DB.prepare(`DELETE FROM planner_versions WHERE seq IN (${REMOVED})`).bind(userId, deletions),
          env.DB.prepare(
            `DELETE FROM planner_versions WHERE seq IN (SELECT oldest.seq FROM planner_versions AS oldest WHERE oldest.user_id = ?1 AND oldest.deleted = 1
              ORDER BY oldest.seq LIMIT MAX(0, COALESCE((SELECT marks FROM planner_usage WHERE user_id = ?1), 0) - ?2))`,
          ).bind(userId, marks),
        ]
      : []),
    env.DB.prepare("UPDATE planner_usage SET bytes = -1 WHERE user_id = ? AND bytes > ? AND bytes > previous").bind(userId, limitFor(request.changes, limit)),
  ];
}

const usedBytes = async (env: Env, userId: string): Promise<number> =>
  (await env.DB.prepare("SELECT bytes FROM planner_usage WHERE user_id = ?").bind(userId).first<{ bytes: number }>())?.bytes ?? 0;

const roomOf = async (env: Env, userId: string, limit: number): Promise<Room> => {
  const used = await usedBytes(env, userId);
  const left = (more: number) => Math.max(0, limit + more - used);
  return { plans: left(0), small: left(SMALL_SPARE_BYTES - FILLS_ONLY_BYTES), fills: left(SMALL_SPARE_BYTES) };
};

/** The versions of a push that would be stored: not there yet, and of no deleted record. */
const ADDED = `SELECT DISTINCT sent.value ->> 'kind' AS kind, sent.value ->> 'id' AS id, sent.value ->> 'hlc' AS hlc,
        ${VERSION_BYTES} + LENGTH(CAST(sent.value ->> 'body' AS BLOB)) AS bytes
      FROM json_each(?2) AS sent WHERE ${LIVE}
        AND NOT EXISTS (SELECT 1 FROM planner_versions AS stored WHERE stored.user_id = ?1 AND stored.kind = sent.value ->> 'kind'
          AND stored.record_id = sent.value ->> 'id' AND stored.hlc = sent.value ->> 'hlc' AND stored.device_id = ?3)`;

/**
 * Whether a push is past the limit before anything is written: a full account sends the same again
 * and again, and storing a push only to roll it back is much work for nothing. A push racing this one
 * can still take the room, so `storing` checks again. Deletions alone always go in.
 */
async function isPastLimit(env: Env, userId: string, { changes, deviceId }: SyncRequest, limit: number): Promise<boolean> {
  const deleted = new Set(changes.filter((change) => change.deleted).map(({ kind, id }) => `${kind} ${id}`));
  const live = changes.filter((change) => !change.deleted && !deleted.has(`${change.kind === "savedPlanState" ? "savedPlan" : change.kind} ${change.id}`));
  if (live.length === 0) return false;
  const left = limitFor(changes, limit) - await usedBytes(env, userId);
  const encoder = new TextEncoder();
  if (live.reduce((sum, { body }) => sum + VERSION_BYTES + encoder.encode(body ?? "").length, 0) <= left) return false;
  const added = await env.DB.prepare(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM (${ADDED})`)
    .bind(userId, JSON.stringify(live), deviceId).first<{ bytes: number }>();
  // Each record once, so that deleting it again and again in one push is no more to read.
  const freed = deleted.size === 0 ? undefined : await env.DB.prepare(
    `SELECT COALESCE(SUM(${VERSION_BYTES} + LENGTH(CAST(body AS BLOB))), 0) AS bytes FROM planner_versions WHERE seq IN (${REMOVED})`,
  ).bind(userId, deletionsOf(changes)).first<{ bytes: number }>();
  return (added?.bytes ?? 0) - (freed?.bytes ?? 0) > Math.max(0, left);
}

export async function routeSync(request: Request, env: Env, path: string[], deps: Deps): Promise<Response | null> {
  if (path[0] !== "sync") return null;
  if (path.length !== 1) return error(404, "not-found");
  if (!syncEnabled(env)) return error(503, "sync-disabled");
  if (request.method !== "POST") return error(405, "method-not-allowed", { allow: "POST" });
  if (!isSameOrigin(request, env.APP_ORIGIN)) return error(403, "cross-origin");

  const now = deps.now();
  if (!(await mayLookUp(request, env))) return error(429, "rate-limited");
  const session = await currentSession(env, request, now);
  if (session === null) return error(401, "signed-out");
  // Another tab can have signed in to another account since the client looked. The records in this
  // call are for the account it names, so it goes no further under another.
  if (request.headers.get(ACCOUNT_HEADER) !== session.userId) return error(409, "account-changed");
  if (!(await withinLimit(env.SYNC_LIMITER, `sync:${session.userId}`))) return error(429, "rate-limited");

  const parsed = parseSyncRequest(await readJson(request, MAX_REQUEST_BYTES));
  if ("problem" in parsed) {
    if (typeof parsed.problem === "string") return error(400, parsed.problem);
    return json({ error: "entry-refused", ...parsed.problem }, 422);
  }

  if (parsed.changes.length > 0) {
    // Such a change would win over every later one until its time came, and every device that knows
    // better would refuse it. The device keeps it, and gives it another stamp once its clock is right.
    if (parsed.changes.some(({ hlc }) => (parseHlc(hlc)?.ms ?? 0) > now + MAX_AHEAD_MS)) return json({ error: "clock-ahead", now }, 409);
    const repeated = repeatedKeys(parsed);
    if (repeated.length > 0) return json({ error: "conflicting-version", conflicts: repeated }, 409);
    const conflicts = await conflictingVersions(env, session.userId, parsed);
    if (conflicts.length > 0) return json({ error: "conflicting-version", conflicts }, 409);
    const limit = deps.accountBytes ?? MAX_ACCOUNT_BYTES;
    const full = async () => {
      const { results: added } = await env.DB.prepare(ADDED).bind(session.userId, JSON.stringify(parsed.changes), parsed.deviceId).all<VersionKey>();
      const adds = new Set(added.map(({ kind, id, hlc }) => JSON.stringify([kind, id, hlc])));
      const free = parsed.changes.filter(({ kind, id, hlc, deleted }) => !deleted && !adds.has(JSON.stringify([kind, id, hlc]))).map(({ kind, id, hlc }) => ({ kind, id, hlc }));
      return json({ error: "storage-full", room: await roomOf(env, session.userId, limit), free }, 507);
    };
    if (await isPastLimit(env, session.userId, parsed, limit)) return full();
    try {
      await env.DB.batch(storing(env, session.userId, parsed, now, limit, deps.accountMarks ?? MAX_ACCOUNT_MARKS));
    } catch (cause) {
      // One of two CHECKs refused the push. What is stored tells which.
      if (!(cause instanceof Error) || !/CHECK constraint/i.test(cause.message)) throw cause;
      const conflicts = await conflictingVersions(env, session.userId, parsed);
      if (conflicts.length > 0) return json({ error: "conflicting-version", conflicts }, 409);
      return full();
    }
  }

  // The newest version at this moment bounds the page, so the cursor can move past this device's
  // own versions without skipping one another device commits while this request runs.
  const latest = await env.DB.prepare("SELECT MAX(seq) AS seq FROM planner_versions WHERE user_id = ?")
    .bind(session.userId)
    .first<{ seq: number | null }>();
  const ceiling = latest?.seq ?? 0;
  const size = deps.pullPage ?? PULL_PAGE;
  // Only what this very request carries is left out, never every version of the asking device's id:
  // two installations can share one, and each needs the other's work.
  const sent = JSON.stringify(parsed.changes.map(({ kind, id, hlc }) => JSON.stringify([kind, id, hlc])));
  const waiting = `FROM planner_versions
      WHERE user_id = ?1 AND seq > ?2 AND seq <= ?3 AND NOT (device_id = ?4 AND json_array(kind, record_id, hlc) IN (SELECT value FROM json_each(?5)))`;
  // The sizes first: a hundred saved plans would be more than the Worker can hold at once.
  const { results: sizes } = await env.DB.prepare(`SELECT seq, COALESCE(LENGTH(CAST(body AS BLOB)), 0) AS bytes ${waiting} ORDER BY seq LIMIT ?6`)
    .bind(session.userId, parsed.cursor, ceiling, parsed.deviceId, sent, size + 1)
    .all<{ seq: number; bytes: number }>();
  let count = 0;
  let bytes = 0;
  for (const row of sizes.slice(0, size)) {
    bytes += row.bytes;
    if (count > 0 && bytes > (deps.pullPageBytes ?? PULL_PAGE_BYTES)) break;
    count += 1;
  }
  const more = sizes.length > count;
  const cursor = more ? sizes[count - 1]!.seq : Math.max(parsed.cursor, ceiling);
  const page = count === 0
    ? []
    : (await env.DB.prepare(`SELECT seq, kind, record_id, hlc, device_id, deleted, body ${waiting} ORDER BY seq`)
        .bind(session.userId, parsed.cursor, sizes[count - 1]!.seq, parsed.deviceId, sent)
        .all<VersionRow>()).results;

  return json({
    accepted: parsed.changes.length,
    cursor,
    more,
    now,
    ...(parsed.changes.length > 0 ? { room: await roomOf(env, session.userId, deps.accountBytes ?? MAX_ACCOUNT_BYTES) } : {}),
    changes: page.map((row) => ({
      seq: row.seq,
      kind: row.kind,
      id: row.record_id,
      hlc: row.hlc,
      deviceId: row.device_id,
      deleted: row.deleted === 1,
      body: row.body,
    })),
  } satisfies SyncPage);
}
