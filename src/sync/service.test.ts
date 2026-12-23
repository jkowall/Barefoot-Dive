import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountClient } from "../auth";
import type { Batch, SyncState } from "../storage/database";
import type { CallResult } from "./call";
import { AFTER_WRITE_MS, BUSY_MS, FIRST_RETRY_MS, FRESH_MS, LAST_RETRY_MS, REGULAR_MS, createSyncService, type Exclusive, type SyncStatus } from "./service";

/** When a tab syncs. What a sync does is tested against the Worker in worker/devices.test.ts. */

const ok = <T>(value: T) => Promise.resolve({ ok: true as const, value });

function setUp(options: { readonly state?: SyncState; readonly account?: string } = {}) {
  const world = {
    state: options.state,
    waiting: 0,
    /** Undefined when signed out. */
    account: "account" in options ? options.account : "a-1",
    session: undefined as Awaited<ReturnType<AccountClient["session"]>> | undefined,
    sessions: 0,
    /** How often storage heard that another account is signed in. */
    elsewhere: 0,
    /** How often storage heard that the server refused this account. */
    met: 0,
    signingIn: "",
    calls: [] as Batch[],
    answer: (): Promise<CallResult> => Promise.resolve({ kind: "page", page: { accepted: 0, cursor: 1, more: false, now: 0, changes: [] } }),
    lockedElsewhere: false,
    visible: true,
    statuses: [] as SyncStatus[],
  };
  const store = {
    overview: () => Promise.resolve({ session: world.signingIn, unclaimedChanges: [], unclaimedRecords: [], ...(world.state === undefined ? {} : { state: world.state }), waiting: world.waiting, unclaimed: 0, unclaimedDeletions: [], arriving: false, held: [], refused: [] }),
    beginAccount: (accountId: string, replace: boolean, known?: string) => {
      if (world.state?.elsewhere !== undefined && world.state.accountId === accountId && world.state.elsewhere !== known) return Promise.resolve("ask-again" as const);
      if (world.state !== undefined && world.state.accountId !== accountId && !replace) {
        world.elsewhere += 1;
        return Promise.resolve("other-account" as const);
      }
      if (world.state?.accountId !== accountId) world.state = { accountId, cursor: 0 };
      return Promise.resolve("started" as const);
    },
    accountChanged: () => { world.met += 1; return Promise.resolve(); },
    retryHeld: () => Promise.resolve([]),
    nextBatch: () => Promise.resolve({ accountId: world.state?.accountId ?? "", session: "", deviceId: "d", cursor: 0, changes: [], entries: [] }),
    applyPage: (_batch: Batch, _page: unknown, stopped: () => boolean) => {
      if (stopped()) return Promise.resolve("dropped" as const);
      world.waiting = 0;
      return Promise.resolve([]);
    },
    finished: () => Promise.resolve(true),
  };
  const exclusive: Exclusive = (work, wait) => (world.lockedElsewhere && !wait ? Promise.resolve("busy" as const) : work());
  const service = createSyncService({
    store: store as never,
    call: (sent) => { world.calls.push(sent); return world.answer(); },
    session: () => {
      world.sessions += 1;
      if (world.session !== undefined) return Promise.resolve(world.session);
      return ok(world.account === undefined ? { signedIn: false } : { signedIn: true, sessionId: "s", accountId: world.account, confirmed: true, providers: [] });
    },
    exclusive,
    changed: () => Promise.resolve(),
    started: () => undefined,
    progress: () => undefined,
    onStatus: (status) => world.statuses.push(status),
    visible: () => world.visible,
  });
  return { world, service };
}

const synced: SyncState = { accountId: "a-1", cursor: 1 };
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("when this tab syncs", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("makes no request on a device where nobody signed in, whatever happens there", async () => {
    const { world, service } = setUp();
    await service.now();
    service.written();
    service.returned();
    await pass(2 * REGULAR_MS);
    expect(world.sessions).toBe(0);
    expect(world.calls).toEqual([]);
    expect(world.statuses).toEqual([]);
  });

  it("starts for the account the diver saw, and then goes on every minute, without a word", async () => {
    const { world, service } = setUp();
    await service.begin("a-1", false);
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "done" });
    expect(world.calls).toHaveLength(1);
    const { sessions, statuses: { length } } = world;
    await pass(REGULAR_MS);
    expect(world.calls).toHaveLength(2);
    expect(world.sessions).toBe(sessions);
    expect(world.statuses.slice(length).some(({ running }) => running)).toBe(false);
  });

  it("starts by itself once signed in, but never moves a device to another account", async () => {
    const { world, service } = setUp();
    await service.signedIn("a-1");
    expect(world.calls.map((sent) => sent.accountId)).toEqual(["a-1"]);
    // The dialog tells of it each time it reads the account.
    await service.signedIn("a-1");
    expect(world.calls).toHaveLength(1);
    world.account = "a-2";
    await service.signedIn("a-2");
    expect(world.calls).toHaveLength(1);
    expect(world.state?.accountId).toBe("a-1");
  });

  it("asks at once when the regular sync meets another account", async () => {
    const { world, service } = setUp({ state: synced });
    await service.now();
    world.account = "a-2";
    world.answer = () => Promise.resolve({ kind: "account-changed" });
    await pass(REGULAR_MS);
    expect(world.calls).toHaveLength(2);
    expect(world.met).toBe(1);
    expect(world.elsewhere).toBe(1);
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "other-account" });
  });

  it("asks the server again when another tab met another account, though the last sync went well", async () => {
    const { world, service } = setUp({ state: synced });
    await service.now();
    world.state = { ...synced, elsewhere: "noted" };
    world.account = "a-2";
    const { sessions } = world;
    await pass(REGULAR_MS);
    expect(world.sessions).toBe(sessions + 1);
    expect(world.calls).toHaveLength(1);
    expect(world.statuses.at(-1)?.outcome).toBe("other-account");
  });

  it("takes no answer about the session from before another tab met another account", async () => {
    const { world, service } = setUp({ state: synced });
    world.session = undefined;
    const asking = service.now();
    await Promise.resolve();
    world.state = { ...synced, elsewhere: "later" };
    await asking;
    expect(world.calls).toEqual([]);
    expect(world.state?.elsewhere).toBe("later");
    expect(world.statuses.at(-1)?.outcome).toBe("account-changed");
  });

  it("forgets a start that still waits for a connection once the diver signs out", async () => {
    const { world, service } = setUp();
    world.session = { ok: false, failure: "offline" };
    await service.signedIn("a-1");
    service.stop();
    world.session = undefined;
    await service.now();
    await pass(2 * LAST_RETRY_MS);
    expect(world.state).toBeUndefined();
    expect(world.calls).toEqual([]);
  });

  it("forgets what the diver agreed to when another tab signed out before a call could begin it", async () => {
    const { world, service } = setUp({ state: synced, account: "a-2" });
    world.session = { ok: false, failure: "offline" };
    await service.begin("a-2", true);
    world.signingIn = "later";
    world.session = undefined;
    await pass(FIRST_RETRY_MS);
    expect(world.calls).toEqual([]);
    expect(world.state?.accountId).toBe("a-1");
  });

  it("forgets what the diver agreed to when another tab signed out while it waited for its turn", async () => {
    const { world, service } = setUp({ state: synced, account: "a-1" });
    const page = world.answer;
    let answer: () => void = () => undefined;
    world.answer = () => new Promise((resolve) => { answer = () => resolve({ kind: "offline" }); });
    const running = service.now();
    await pass(0);
    world.account = "a-2";
    const asked = service.begin("a-2", true);
    await pass(0);
    // Signed out in another tab, and in again to the same account.
    world.signingIn = "later";
    world.answer = page;
    answer();
    await running;
    await asked;
    expect(world.state?.accountId).toBe("a-1");
    expect(world.calls).toHaveLength(1);
  });

  it("does not tie the device to an account that is signed out while it is asked for", async () => {
    const { world, service } = setUp();
    const starting = service.signedIn("a-1");
    service.stop();
    await starting;
    const again = service.begin("a-1", false);
    service.stop();
    await again;
    expect(world.state).toBeUndefined();
    expect(world.calls).toEqual([]);
  });

  it("does not start when another tab signed in to another account since", async () => {
    const { world, service } = setUp({ account: "a-2" });
    await service.begin("a-1", false);
    expect(world.calls).toEqual([]);
    expect(world.state).toBeUndefined();
    expect(world.statuses.at(-1)?.outcome).toBe("account-changed");
  });

  it("asks before it goes on with another account, and makes no call until the diver chose", async () => {
    const { world, service } = setUp({ state: synced, account: "a-2" });
    await service.now();
    await pass(2 * REGULAR_MS);
    expect(world.calls).toEqual([]);
    expect(world.statuses.at(-1)?.outcome).toBe("other-account");
    expect(world.elsewhere).toBe(1);
    await service.begin("a-2", true);
    expect(world.calls.map((sent) => sent.accountId)).toEqual(["a-2"]);
  });

  it("sends a write a second later, once for several, and asks nothing when none waits", async () => {
    const { world, service } = setUp({ state: synced });
    await service.now();
    const before = world.sessions;
    service.written();
    await pass(AFTER_WRITE_MS);
    expect(world.sessions).toBe(before);
    world.waiting = 2;
    service.written();
    await pass(AFTER_WRITE_MS / 2);
    service.written();
    await pass(AFTER_WRITE_MS / 2);
    expect(world.calls).toHaveLength(2);
    // Writes with nothing to send, such as typed values, never put the regular sync off.
    for (let step = 0; step < 9; step += 1) {
      service.written();
      await pass(REGULAR_MS / 10);
    }
    expect(world.calls).toHaveLength(2);
    await pass(REGULAR_MS);
    expect(world.calls).toHaveLength(3);
  });

  it("sends a write made during a sync after it", async () => {
    const { world, service } = setUp({ state: synced });
    const first = world.answer;
    world.answer = async () => {
      world.answer = first;
      service.written();
      await pass(AFTER_WRITE_MS);
      return first();
    };
    await service.now();
    world.waiting = 1;
    await pass(AFTER_WRITE_MS);
    expect(world.calls).toHaveLength(2);
  });

  it("sends what waits at once when the app goes out of view, and holds the regular sync until it is back", async () => {
    const { world, service } = setUp({ state: synced });
    await service.now();
    world.waiting = 1;
    service.written();
    world.visible = false;
    service.leaving();
    await pass(0);
    expect(world.calls).toHaveLength(2);
    await pass(3 * REGULAR_MS);
    expect(world.calls).toHaveLength(2);
    world.visible = true;
    service.returned();
    await pass(0);
    expect(world.calls).toHaveLength(3);
    // In view and online tell of one return.
    service.returned();
    await pass(FRESH_MS);
    expect(world.calls).toHaveLength(3);
    service.returned();
    await pass(0);
    expect(world.calls).toHaveLength(4);
  });

  it("tries again after a failure, each time later, up to five minutes", async () => {
    const { world, service } = setUp({ state: synced });
    world.answer = () => Promise.resolve({ kind: "offline" });
    await service.now();
    for (const [wait, calls] of [[FIRST_RETRY_MS, 2], [2 * FIRST_RETRY_MS, 3], [4 * FIRST_RETRY_MS, 4], [8 * FIRST_RETRY_MS, 5], [LAST_RETRY_MS, 6], [LAST_RETRY_MS, 7]] as const) {
      await pass(wait - 1);
      expect(world.calls).toHaveLength(calls - 1);
      await pass(1);
      expect(world.calls).toHaveLength(calls);
    }
    // The diver need not wait.
    await service.now();
    expect(world.calls).toHaveLength(8);
  });

  it.each(["signed-out", "off"] as const)("does not go on asking by itself once %s, until the app is opened again", async (kind) => {
    const { world, service } = setUp({ state: synced });
    world.answer = () => Promise.resolve({ kind });
    await service.now();
    await pass(4 * REGULAR_MS);
    expect(world.calls).toHaveLength(1);
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: kind });
    service.returned();
    await pass(0);
    expect(world.calls).toHaveLength(2);
  });

  it("says why when the account could not be read", async () => {
    const { world, service } = setUp({ state: synced });
    for (const [failure, outcome] of [["offline", "offline"], ["unavailable", "off"], ["signed-out", "signed-out"], ["refused", "server"]] as const) {
      world.session = { ok: false, failure };
      await service.now();
      expect(world.statuses.at(-1)).toEqual({ running: false, outcome });
    }
    world.session = undefined;
    world.account = undefined;
    await service.now();
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "signed-out" });
    expect(world.calls).toEqual([]);
  });

  it("still starts what the diver agreed to when the server first did not answer, and asks no faster than after any failure", async () => {
    const { world, service } = setUp();
    world.session = { ok: false, failure: "offline" };
    await service.begin("a-1", false);
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "offline" });
    await pass(FIRST_RETRY_MS - 1);
    expect(world.sessions).toBe(1);
    await pass(1);
    expect(world.sessions).toBe(2);
    world.session = undefined;
    await pass(2 * FIRST_RETRY_MS);
    expect(world.state?.accountId).toBe("a-1");
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "done" });
  });

  it("forgets it once another account is signed in, and then asks nothing", async () => {
    const { world, service } = setUp();
    world.session = { ok: false, failure: "offline" };
    await service.begin("a-1", false);
    world.session = undefined;
    world.account = "a-2";
    await pass(FIRST_RETRY_MS);
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "account-changed" });
    world.account = "a-1";
    const { sessions } = world;
    await pass(4 * REGULAR_MS);
    expect(world.sessions).toBe(sessions);
    expect(world.state).toBeUndefined();
  });

  it("leaves a write to the next try after a failure, and to the diver when only they can go on", async () => {
    const { world, service } = setUp({ state: synced });
    world.waiting = 1;
    world.answer = () => Promise.resolve({ kind: "offline" });
    await service.now();
    service.written();
    await pass(FIRST_RETRY_MS - 1);
    expect(world.calls).toHaveLength(1);
    world.answer = () => Promise.resolve({ kind: "signed-out" });
    await pass(1);
    expect(world.calls).toHaveLength(2);
    service.written();
    await pass(4 * REGULAR_MS);
    expect(world.calls).toHaveLength(2);
    service.returned();
    await pass(0);
    expect(world.calls).toHaveLength(3);
  });

  it("leaves it to the tab that syncs already, and tries again soon when something still waits here", async () => {
    const { world, service } = setUp({ state: synced });
    world.lockedElsewhere = true;
    world.waiting = 1;
    service.written();
    await pass(AFTER_WRITE_MS);
    expect(world.calls).toEqual([]);
    expect(world.statuses.at(-1)?.running).toBe(false);
    world.lockedElsewhere = false;
    await pass(BUSY_MS);
    expect(world.calls).toHaveLength(1);
  });

  it("syncs again after the regular time when another tab had the turn", async () => {
    const { world, service } = setUp({ state: synced });
    world.lockedElsewhere = true;
    service.returned();
    await pass(BUSY_MS);
    world.lockedElsewhere = false;
    await pass(REGULAR_MS);
    expect(world.calls.length).toBeGreaterThan(0);
  });

  it("stops: a sync under way applies nothing more, and a later one runs again", async () => {
    const { world, service } = setUp({ state: synced });
    const page = world.answer;
    world.answer = () => { service.stop(); return page(); };
    world.waiting = 1;
    await service.now();
    expect(world.waiting).toBe(1);
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "stopped" });
    world.answer = page;
    await service.now();
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "done" });
  });

  it("sends nothing that was planned once the diver signs out, since that can fail", async () => {
    const { world, service } = setUp({ state: synced });
    await service.now();
    world.waiting = 1;
    service.written();
    service.stop();
    await pass(REGULAR_MS - 1);
    expect(world.calls).toHaveLength(1);
    // And then goes on, since the diver is still signed in.
    await pass(1);
    expect(world.calls).toHaveLength(2);
  });

  it("closes: a sync under way ends after its call, and none follows", async () => {
    const { world, service } = setUp({ state: synced });
    const page = world.answer;
    world.answer = () => { service.close(); return page(); };
    await service.now();
    service.written();
    await pass(2 * REGULAR_MS);
    expect(world.calls).toHaveLength(1);
  });

  it("does not let a write made during a sync that failed pass over the wait", async () => {
    const { world, service } = setUp({ state: synced });
    world.waiting = 1;
    let answer: (result: CallResult) => void = () => undefined;
    world.answer = () => new Promise((resolve) => { answer = resolve; });
    const running = service.now();
    await pass(1_000);
    service.written();
    answer({ kind: "offline" });
    await running;
    expect(world.calls).toHaveLength(1);
    await pass(FIRST_RETRY_MS - 1_000);
    expect(world.calls).toHaveLength(1);
    await pass(1_000);
    expect(world.calls).toHaveLength(2);
    service.close();
  });

  it("discards only right after a sync that finished, in the signing-in it was asked in, and syncs again", async () => {
    const { world, service } = setUp({ state: synced });
    const done: string[] = [];
    const discard = () => service.discard((session) => { done.push(`${session === world.signingIn} after ${world.calls.length}`); return Promise.resolve(); });
    const page = world.answer;
    world.answer = () => Promise.resolve({ kind: "offline" });
    await discard();
    expect(done).toEqual([]);
    expect(world.statuses.at(-1)).toEqual({ running: false, outcome: "offline" });
    world.answer = page;
    world.account = undefined;
    await discard();
    world.account = "a-2";
    await discard();
    expect(done).toEqual([]);
    world.account = "a-1";
    world.calls.length = 0;
    await discard();
    expect(done).toEqual(["true after 1"]);
    expect(world.calls).toHaveLength(2);
    // Signed out here while the first of the two syncs ran.
    world.answer = () => { service.stop(); return page(); };
    await discard();
    expect(done).toHaveLength(1);
    service.close();
  });
});
