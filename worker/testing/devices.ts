/** Devices that sync through the real Worker over an in-memory D1, each with its own database and clock. */
import { IDBFactory } from "fake-indexeddb";
import { openLibrary, type Library } from "../../src/storage/library";
import { MemoryStorage } from "../../src/storage/testing/fixtures";
import type { StorageResult } from "../../src/storage/types";
import { createSyncCall, type CallOptions } from "../../src/sync/call";
import { runSync, type SyncResult } from "../../src/sync/run";
import type { PushedChange, SyncRequest } from "../../src/sync/transport";
import type { Env } from "../env";
import { handle } from "../index";
import { createSession } from "../sessions";
import { createTestD1, type TestD1 } from "./d1";

const ORIGIN = "https://planner.example";
type Send = () => Promise<Response>;

export const value = <T>(result: StorageResult<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
export const offline = (): never => { throw new TypeError("Failed to fetch"); };

export class World {
  public readonly db: TestD1 = createTestD1();
  public now = Date.UTC(2026, 11, 22, 9);
  public pageBytes: number | undefined;
  /** What an account may hold, when a test makes it less. */
  public accountBytes: number | undefined;
  private readonly env: Env = { ASSETS: { fetch: async () => new Response("asset") }, DB: this.db, APP_ORIGIN: ORIGIN, AUTH_ENABLED: "true", SYNC_ENABLED: "true" };

  public account(id: string): void { this.db.raw.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)").run(id, this.now); }
  public async cookie(accountId: string): Promise<string> { return (await createSession(this.env, accountId, this.now)).cookie.split(";")[0]; }
  public send(init: RequestInit, cookie: string): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("origin", ORIGIN);
    return handle(new Request(`${ORIGIN}/api/sync`, { method: "POST", headers, body: init.body as string }), this.env, { now: () => this.now, fetch, ...(this.pageBytes === undefined ? {} : { pullPageBytes: this.pageBytes }), ...(this.accountBytes === undefined ? {} : { accountBytes: this.accountBytes }) });
  }
  public rows(): readonly { kind: string; record_id: string; deleted: number; body: string | null }[] {
    return this.db.raw.prepare("SELECT kind, record_id, deleted, body FROM planner_versions ORDER BY seq").all() as never;
  }
  public async device(accountId = "account-1", storage = new MemoryStorage(), factory = new IDBFactory()): Promise<Device> {
    this.account(accountId);
    const device = new Device(this, storage, factory, accountId, await this.cookie(accountId));
    await device.open();
    return device;
  }
}

export class Device {
  public library!: Library;
  /** How far this device's clock is off. */
  public skew = 0;
  public network: (send: Send) => Promise<Response> = (send) => send();
  public readonly sent: PushedChange[] = [];
  constructor(private readonly world: World, private readonly storage: MemoryStorage, private readonly factory: IDBFactory, public accountId: string, public cookie: string) {}

  public async open(): Promise<void> { this.library = await this.tab(); }
  /** Another tab of this browser, which this one does not hear of. */
  public async tab(): Promise<Library> {
    const now = () => this.world.now + this.skew;
    const library = await openLibrary({ storage: this.storage, factory: this.factory, now, clock: () => new Date(now()).toISOString(), channel: () => undefined });
    library.tellsOfSync((await library.database!.overview()).state !== undefined);
    return library;
  }
  public async sync(options: { readonly replace?: boolean; readonly stopped?: () => boolean } = {}): Promise<SyncResult["kind"]> {
    await this.library.settled();
    const post: CallOptions["fetch"] = (_input, init) => {
      this.sent.push(...(JSON.parse(init!.body as string) as SyncRequest).changes);
      return this.network(() => this.world.send(init!, this.cookie));
    };
    const known = (await this.library.database!.overview()).state?.elsewhere;
    const { kind } = await runSync({ store: this.library.database!, call: createSyncCall({ fetch: post }), accountId: this.accountId, ...(known === undefined ? {} : { known }), ...options, changed: this.library.arrived });
    // As the screens do once the device syncs.
    this.library.tellsOfSync((await this.library.database!.overview()).state !== undefined);
    return kind;
  }
  /** What the diver sees, without the count of changes that is each device's own. */
  public shown() {
    const cylinders = value(this.library.tankBank.list()).map((record) => ({ ...record, revision: 0 }));
    return JSON.parse(JSON.stringify({ cylinders, plans: value(this.library.savedPlans.list()), units: this.library.preferences() })) as { cylinders: { id: string; name: string }[]; plans: { id: string; title: string }[]; units: object };
  }
}

/** Two rounds bring everything everywhere: one to send, one to take. */
export async function settle(...devices: readonly Device[]): Promise<void> {
  for (let round = 0; round < 2; round += 1) {
    for (const device of devices) {
      const kind = await device.sync();
      if (kind !== "done") throw new Error(`The sync ended with ${kind}.`);
    }
  }
}
