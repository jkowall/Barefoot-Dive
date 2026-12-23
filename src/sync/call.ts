/**
 * One sync call to the Worker (documentation/sync.md): sends a batch for one account
 * and says what came of it. An answer counts only when it is a page of the right shape. Anything
 * else changes nothing here, and is told apart by its status and its code, never by one alone.
 */
import type { FetchLike } from "../auth/client";
import type { Batch } from "../storage/database";
import { ACCOUNT_HEADER } from "./transport";
import type { Room, PulledChange, SyncPage, SyncRequest, VersionKey } from "./transport";

export type CallResult =
  | { readonly kind: "page"; readonly page: SyncPage }
  /** The server stored nothing of the batch because of this one entry. */
  | { readonly kind: "entry-refused"; readonly entry: VersionKey; readonly reason: "too-large" | "invalid" }
  /** These entries carry a stamp the server holds with another body. */
  | { readonly kind: "conflicting-version"; readonly conflicts: readonly VersionKey[] }
  /** This device made changes while its clock was ahead of the server's. */
  | { readonly kind: "clock-ahead"; readonly now: number }
  /** The account holds all it may, so nothing of the batch was stored. `free` of it take no room: the server has them already, or needs them no more. */
  | { readonly kind: "full"; readonly room: Room; readonly free: readonly VersionKey[] }
  | { readonly kind: "account-changed" | "signed-out" | "rate-limited" | "off" | "offline" | "server" };

export type SyncCall = (batch: Batch) => Promise<CallResult>;

export interface CallOptions {
  readonly fetch?: FetchLike;
  readonly base?: string;
  /** A call without its whole answer by then is given up, and an answer that comes later is never used. */
  readonly timeoutMs?: number;
}

/** Long enough for a full request and page on a slow connection at a dive site. */
const DEFAULT_TIMEOUT_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isKey(value: unknown): value is VersionKey {
  return isRecord(value) && typeof value.kind === "string" && typeof value.id === "string" && typeof value.hlc === "string";
}

function isChange(value: unknown): value is PulledChange {
  return isKey(value) && isRecord(value) && Number.isSafeInteger(value.seq) && typeof value.deviceId === "string" && typeof value.deleted === "boolean" && (value.body === null || typeof value.body === "string");
}

const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isRoom = (value: unknown): value is Room => isRecord(value) && isSize(value.plans) && isSize(value.small) && isSize(value.fills);

/** The page, or undefined when the answer is not one for this batch. */
function pageFrom(body: unknown, batch: Batch): SyncPage | undefined {
  if (!isRecord(body) || body.accepted !== batch.changes.length || typeof body.more !== "boolean" || !Number.isSafeInteger(body.now) || !Array.isArray(body.changes) || !body.changes.every(isChange)) return undefined;
  if (!Number.isSafeInteger(body.cursor) || (body.cursor as number) < batch.cursor) return undefined;
  // A page that says more is to come and moves the cursor nowhere would be asked for forever.
  if (body.more && body.cursor === batch.cursor) return undefined;
  return { accepted: batch.changes.length, cursor: body.cursor as number, more: body.more, now: body.now as number, changes: body.changes, ...(isRoom(body.room) ? { room: body.room } : {}) };
}


function resultFrom(status: number, body: unknown, batch: Batch): CallResult {
  const server = { kind: "server" } as const;
  if (status === 200) {
    const page = pageFrom(body, batch);
    return page === undefined ? server : { kind: "page", page };
  }
  const code = isRecord(body) ? body.error : undefined;
  if (status === 401) return { kind: "signed-out" };
  if (status === 429) return { kind: "rate-limited" };
  if (status === 503 && (code === "sync-disabled" || code === "accounts-disabled")) return { kind: "off" };
  if (status === 507 && code === "storage-full" && isRecord(body)) {
    const { room, free } = body;
    // Of nothing sent, nothing can be too much.
    return isRoom(room) && Array.isArray(free) && free.every(isKey) && batch.changes.length > 0 ? { kind: "full", room, free } : server;
  }
  if (status === 409 && code === "account-changed") return { kind: "account-changed" };
  if (status === 409 && code === "clock-ahead" && isRecord(body) && Number.isSafeInteger(body.now)) return { kind: "clock-ahead", now: body.now as number };
  if (status === 409 && code === "conflicting-version" && isRecord(body) && Array.isArray(body.conflicts) && body.conflicts.every(isKey)) return { kind: "conflicting-version", conflicts: body.conflicts };
  if (status === 422 && code === "entry-refused" && isRecord(body) && isKey(body.entry) && (body.reason === "too-large" || body.reason === "invalid")) {
    const { kind, id, hlc } = body.entry;
    // One the batch did not hold is no answer to it.
    const sent = batch.changes.some((change) => change.kind === kind && change.id === id && change.hlc === hlc);
    return sent ? { kind: "entry-refused", entry: { kind, id, hlc }, reason: body.reason } : server;
  }
  return server;
}

export function createSyncCall(options: CallOptions = {}): SyncCall {
  // Called through a wrapper: the browser's fetch refuses to run detached from the window.
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const url = `${options.base ?? "/api"}/sync`;
  return async (batch) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const request: SyncRequest = { deviceId: batch.deviceId, cursor: batch.cursor, changes: batch.changes };
      const answer = async (): Promise<Response> => fetchImpl(url, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { accept: "application/json", "content-type": "application/json", [ACCOUNT_HEADER]: batch.accountId },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      const givenUp = new Promise<"given-up">((resolve) => controller.signal.addEventListener("abort", () => resolve("given-up")));
      const whole = answer().then(async (response) => ({ status: response.status, text: await response.text() }));
      const outcome = await Promise.race([whole, givenUp]);
      if (outcome === "given-up") {
        // Whatever it still brings is dropped, an error included.
        whole.catch(() => undefined);
        return { kind: "offline" };
      }
      const { status, text } = outcome;
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      return resultFrom(status, body, batch);
    } catch {
      return { kind: "offline" };
    } finally {
      clearTimeout(timer);
    }
  };
}
