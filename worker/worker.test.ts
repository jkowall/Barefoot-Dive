import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./env";
import { clearKeyCache } from "./idToken";
import { SESSION_HEADER } from "./auth";
import { handle } from "./index";
import { APPLE, GOOGLE } from "./providers";
import { ACCOUNT_HEADER } from "../src/sync/transport";
import { createTestD1, type TestD1 } from "./testing/d1";
import { createTestProvider, type TestProvider } from "./testing/tokens";

const ORIGIN = "https://planner.example";
const START = Date.UTC(2026, 11, 21, 12, 0, 0);

let db: TestD1;
let clock: number;
let google: TestProvider;
let apple: TestProvider;
/** What the fake Google token endpoint returns for the next code exchange. */
let nextGoogleToken: () => Promise<string>;
/** When set, the fake Google token endpoint throws this instead of answering. */
let tokenEndpointFailure: Error | null;
let tokenRequests: URLSearchParams[];

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async () => new Response("asset") },
    DB: db,
    APP_ORIGIN: ORIGIN,
    AUTH_ENABLED: "true",
    SYNC_ENABLED: "true",
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    APPLE_SERVICES_ID: "apple-services-id",
    ...overrides,
  };
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === GOOGLE.jwksUrl) return Response.json(google.jwks);
  if (url === APPLE.jwksUrl) return Response.json(apple.jwks);
  if (url === GOOGLE.tokenUrl) {
    if (tokenEndpointFailure !== null) throw tokenEndpointFailure;
    tokenRequests.push(new URLSearchParams(String(init?.body)));
    return Response.json({ id_token: await nextGoogleToken() });
  }
  return new Response("unexpected", { status: 599 });
};

/** A browser: keeps cookies between requests and sends the app's Origin on writes. */
class Browser {
  readonly cookies = new Map<string, string>();
  constructor(private env: Env = makeEnv(), private readonly limits: { readonly pullPageBytes?: number; readonly accountBytes?: number } = {}) {}

  setEnv(env: Env): void {
    this.env = env;
  }

  async request(path: string, init: RequestInit & { origin?: string | null } = {}): Promise<Response> {
    const response = await this.send(path, init);
    this.receive(response);
    return response;
  }

  /** Sends a request with the cookies held now. Its answer changes none until `receive`, as when it is delayed. */
  async send(path: string, init: RequestInit & { origin?: string | null } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    if (cookie) headers.set("cookie", cookie);
    const method = init.method ?? "GET";
    const origin = init.origin === undefined ? (method === "GET" ? null : ORIGIN) : init.origin;
    if (origin !== null) headers.set("origin", origin);
    return handle(new Request(`${ORIGIN}${path}`, { ...init, headers }), this.env, { now: () => clock, fetch: fakeFetch, ...this.limits });
  }

  /** The answer arrives: applies the cookies it sets or clears, to whatever the browser holds by now. */
  receive(response: Response): void {
    for (const setCookie of response.headers.getSetCookie()) {
      const [pair] = setCookie.split(";");
      const [name, value] = pair!.split("=") as [string, string];
      if (/Max-Age=0/.test(setCookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  /** The session this browser's cookie carries now, as `GET /api/auth/session` reports it. */
  async sessionId(): Promise<string> {
    const body = (await (await this.request("/api/auth/session")).json()) as { sessionId?: string };
    return body.sessionId ?? "";
  }

  /** An account write as the app sends it: naming the session the app showed. */
  async write(path: string, method: "POST" | "DELETE", sessionId?: string): Promise<Response> {
    return this.request(path, { method, headers: { [SESSION_HEADER]: sessionId ?? (await this.sessionId()) } });
  }

  /** The address the app starts a sign-in or a link at: a link names the session the app showed. */
  async startPath(provider: "google" | "apple", link: boolean): Promise<string> {
    return `/api/auth/${provider}/start${link ? `?link=1&session=${await this.sessionId()}` : ""}`;
  }

  /** Runs a whole Google sign-in, with the provider returning `subject`. */
  async signInWithGoogle(subject: string, link = false): Promise<Response> {
    const start = await this.request(await this.startPath("google", link));
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("location")!);
    const nonce = authorize.searchParams.get("nonce")!;
    nextGoogleToken = () => google.sign(idClaims("https://accounts.google.com", "google-client", subject, nonce));
    return this.request(`/api/auth/google/callback?state=${authorize.searchParams.get("state")}&code=auth-code`);
  }

  async signInWithApple(subject: string, link = false): Promise<Response> {
    const start = await this.request(await this.startPath("apple", link));
    const authorize = new URL(start.headers.get("location")!);
    const token = await apple.sign(idClaims("https://appleid.apple.com", "apple-services-id", subject, authorize.searchParams.get("nonce")!));
    const form = new URLSearchParams({ state: authorize.searchParams.get("state")!, code: "c", id_token: token });
    // Apple's page posts cross-site: its Origin is Apple's.
    return this.request("/api/auth/apple/callback", { method: "POST", body: form, origin: "https://appleid.apple.com" });
  }
}

function idClaims(iss: string, aud: string, sub: string, nonce: string): Record<string, unknown> {
  return { iss, aud, sub, nonce, iat: clock / 1000, exp: clock / 1000 + 600 };
}

function outcome(response: Response): string | null {
  return new URL(response.headers.get("location") ?? `${ORIGIN}/`).searchParams.get("account");
}

beforeEach(async () => {
  clearKeyCache();
  db = createTestD1();
  clock = START;
  tokenRequests = [];
  tokenEndpointFailure = null;
  google = await createTestProvider("g1");
  apple = await createTestProvider("a1");
});

describe("routing and switches", () => {
  it("passes non-API paths to the static assets", async () => {
    const response = await new Browser().request("/cells");
    expect(await response.text()).toBe("asset");
  });

  it("reports health and which features are on", async () => {
    const response = await new Browser(makeEnv({ AUTH_ENABLED: undefined })).request("/api/health");
    expect(await response.json()).toEqual({ ok: true, accounts: false, sync: false, providers: [] });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("names only the providers it is set up for", async () => {
    const providers = async (settings: Parameters<typeof makeEnv>[0]) => ((await (await new Browser(makeEnv(settings)).request("/api/health")).json()) as { providers: unknown }).providers;
    expect(await providers({})).toEqual(["google", "apple"]);
    expect(await providers({ APPLE_SERVICES_ID: undefined })).toEqual(["google"]);
    expect(await providers({ GOOGLE_CLIENT_SECRET: undefined })).toEqual(["apple"]);
  });

  it("answers 503 for every account and sync request the app makes while sign-in is off", async () => {
    const browser = new Browser(makeEnv({ AUTH_ENABLED: "false" }));
    for (const path of ["/api/auth/session", "/api/account/sessions", "/api/auth/google/other"]) {
      expect((await browser.request(path)).status).toBe(503);
    }
    expect((await browser.request("/api/sync", { method: "POST", body: "{}" })).status).toBe(503);
  });

  it.each([
    ["with its address", ORIGIN],
    ["with no address set", undefined],
  ])("sends a start or a callback back to the app while sign-in is off, %s", async (_name, origin) => {
    const browser = new Browser(makeEnv({ AUTH_ENABLED: "false", APP_ORIGIN: origin as string }));
    const form = new URLSearchParams({ state: "s", id_token: "t" });
    for (const response of [
      await browser.request("/api/auth/google/start"),
      await browser.request("/api/auth/apple/start?link=1&session=s"),
      await browser.request("/api/auth/google/callback?state=s&code=c"),
      await browser.request("/api/auth/apple/callback", { method: "POST", body: form, origin: "https://appleid.apple.com" }),
    ]) {
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/?account=unavailable");
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  });

  it("keeps sync off while SYNC_ENABLED is not true, even with sign-in on", async () => {
    const browser = new Browser(makeEnv({ SYNC_ENABLED: undefined }));
    expect((await browser.request("/api/sync", { method: "POST", body: "{}" })).status).toBe(503);
  });

  it("sends the browser back with an outcome, not JSON, when a provider is not configured", async () => {
    const browser = new Browser(makeEnv({ GOOGLE_CLIENT_SECRET: undefined }));
    browser.cookies.set("__Host-planner_oauth", "a".repeat(43));
    const response = await browser.request("/api/auth/google/start");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/?account=unavailable`);
    // A sign-in another tab has under way keeps its transaction cookie.
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(browser.cookies.has("__Host-planner_oauth")).toBe(true);
  });

  it("sends the browser back with an outcome when sign-in starts or callbacks are rate-limited", async () => {
    const limiter = { limit: async () => ({ success: false }) };
    const browser = new Browser(makeEnv({ AUTH_LIMITER: limiter }));
    const start = await browser.request("/api/auth/apple/start");
    expect(start.status).toBe(303);
    expect(outcome(start)).toBe("rate-limited");
    const callback = await browser.request("/api/auth/google/callback?state=s&code=c");
    expect(callback.status).toBe(303);
    expect(outcome(callback)).toBe("rate-limited");
    const form = new URLSearchParams({ state: "s", id_token: "t" });
    const apple = await browser.request("/api/auth/apple/callback", { method: "POST", body: form, origin: "https://appleid.apple.com" });
    expect(apple.status).toBe(303);
    expect(outcome(apple)).toBe("rate-limited");
  });

  it("returns 404 for unknown API paths and unknown providers", async () => {
    const browser = new Browser();
    expect((await browser.request("/api/nope")).status).toBe(404);
    expect((await browser.request("/api/auth/facebook/start")).status).toBe(404);
    for (const path of ["/api/auth/session/more", "/api/auth/google/start/more", "/api//auth/session", "/api/auth/session/", "/api/account/sessions/a/b"]) {
      expect((await browser.request(path)).status, path).toBe(404);
    }
  });

  it("is off at every address but the app's own, and with an address that is no origin", async () => {
    const ask = async (url: string, env: Env) => (await handle(new Request(url), env, { now: () => clock, fetch: fakeFetch })).json();
    expect(await ask(`${ORIGIN}/api/health`, makeEnv())).toMatchObject({ accounts: true });
    expect(await ask("https://barefoot-planner.example.workers.dev/api/health", makeEnv())).toEqual({ ok: true, accounts: false, sync: false, providers: [] });
    expect(await ask("https://barefoot-planner.example.workers.dev/api/auth/session", makeEnv())).toEqual({ error: "accounts-disabled" });
    for (const origin of [`${ORIGIN}/`, "http://planner.example", "httpfoo"]) expect(await ask(`${ORIGIN}/api/health`, makeEnv({ APP_ORIGIN: origin }))).toMatchObject({ accounts: false });
    expect(await ask(`${ORIGIN}/api/health`, makeEnv({ APP_ORIGIN: "http://localhost:8787" }))).toMatchObject({ accounts: true });
  });

  it("starts no sign-in for another site, and leaves the limit and one under way alone", async () => {
    let asked = 0;
    const browser = new Browser(makeEnv({ AUTH_LIMITER: { limit: async () => { asked += 1; return { success: true }; } } }));
    for (const headers of [{ "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" }, { "sec-fetch-site": "same-site", "sec-fetch-dest": "image" }, { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" }]) {
      const response = await browser.request("/api/auth/google/start", { headers: headers as Record<string, string> });
      expect(outcome(response)).toBe("failed");
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(asked).toBe(0);
    const own = await browser.request("/api/auth/google/start", { headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "document" } });
    expect(own.status).toBe(302);
    expect(own.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("limits lookups of a session by address, and asks nothing for a browser that has none", async () => {
    let asked = 0;
    const browser = new Browser(makeEnv({ SESSION_LIMITER: { limit: async () => { asked += 1; return { success: false }; } } }));
    expect((await browser.request("/api/auth/session")).status).toBe(200);
    expect(asked).toBe(0);
    browser.cookies.set("__Host-planner_session", "a".repeat(43));
    expect((await browser.request("/api/auth/session")).status).toBe(429);
    expect((await browser.request("/api/sync", { method: "POST", body: "{}" })).status).toBe(429);
  });

  it("takes only sessions that name this app, or none, and names those", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-1");
    const app = () => (db.raw.prepare("SELECT app FROM sessions").get() as { app: string | null }).app;
    const signedIn = async () => ((await (await browser.request("/api/auth/session")).json()) as { signedIn: boolean }).signedIn;
    expect(app()).toBe("planner");
    db.raw.prepare("UPDATE sessions SET app = NULL").run();
    expect(await signedIn()).toBe(true);
    expect(app()).toBe("planner");
    for (const other of ["choptima", "blender"]) {
      db.raw.prepare("UPDATE sessions SET app = ?").run(other);
      expect(await signedIn()).toBe(false);
      expect(app()).toBe(other);
    }
    db.raw.prepare("UPDATE sessions SET app = 'planner'").run();
    expect(((await (await browser.request("/api/account/sessions")).json()) as { sessions: object[] }).sessions).toMatchObject([{ app: "planner", current: true }]);
  });

  it("takes no session of another Barefoot app, whose tokens are hashed without this app's name", async () => {
    const env = makeEnv();
    const browser = new Browser(env);
    await browser.signInWithGoogle("g-1");
    const token = "b".repeat(43);
    const plain = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("base64url");
    await env.DB.prepare("INSERT INTO sessions (id, user_id, token_hash, client, created_at, last_seen_at, expires_at) SELECT 'theirs', user_id, ?, 'web', created_at, last_seen_at, expires_at FROM sessions").bind(plain).run();
    browser.cookies.set("__Host-planner_session", token);
    expect(await (await browser.request("/api/auth/session")).json()).toEqual({ signedIn: false });
  });
});

describe("Google sign-in", () => {
  it("sends the user to Google with PKCE, state, nonce, and no profile scope", async () => {
    const start = await new Browser().request("/api/auth/google/start");
    const url = new URL(start.headers.get("location")!);
    expect(url.origin + url.pathname).toBe(GOOGLE.authorizeUrl);
    expect(url.searchParams.get("scope")).toBe("openid");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/google/callback`);
    expect(start.headers.get("set-cookie")).toMatch(/^__Host-planner_oauth=.*Secure; HttpOnly; SameSite=None/);
  });

  it("creates an account, sets a session cookie, and reports who is signed in", async () => {
    const browser = new Browser();
    const callback = await browser.signInWithGoogle("g-sub");
    expect(callback.status).toBe(303);
    expect(outcome(callback)).toBe("signed-in");
    expect(callback.headers.getSetCookie().find((c) => c.startsWith("__Host-planner_session="))).toMatch(/HttpOnly; SameSite=Lax/);
    expect(tokenRequests[0]!.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const session = await (await browser.request("/api/auth/session")).json();
    expect(session).toMatchObject({ signedIn: true, providers: ["google"] });
  });

  it("stores only a hash of the session token", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const token = browser.cookies.get("__Host-planner_session")!;
    const rows = db.raw.prepare("SELECT token_hash FROM sessions").all() as { token_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toContain(token);
  });

  it("signs the same subject in to the same account", async () => {
    await new Browser().signInWithGoogle("g-sub");
    await new Browser().signInWithGoogle("g-sub");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 2 });
  });

  it("refuses a callback whose state does not match", async () => {
    const browser = new Browser();
    await browser.request("/api/auth/google/start");
    const response = await browser.request("/api/auth/google/callback?state=wrong&code=c");
    expect(outcome(response)).toBe("failed");
    expect(browser.cookies.has("__Host-planner_session")).toBe(false);
  });

  it("refuses a callback from a browser that did not start the sign-in", async () => {
    const victim = new Browser();
    const start = await new Browser().request("/api/auth/google/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const response = await victim.request(`/api/auth/google/callback?state=${state}&code=c`);
    expect(outcome(response)).toBe("expired");
  });

  it("uses a sign-in transaction once only", async () => {
    const browser = new Browser();
    const start = await browser.request("/api/auth/google/start");
    const authorize = new URL(start.headers.get("location")!);
    const oauthCookie = browser.cookies.get("__Host-planner_oauth")!;
    nextGoogleToken = () => google.sign(idClaims("https://accounts.google.com", "google-client", "g", authorize.searchParams.get("nonce")!));
    const callbackPath = `/api/auth/google/callback?state=${authorize.searchParams.get("state")}&code=c`;
    expect(outcome(await browser.request(callbackPath))).toBe("signed-in");
    browser.cookies.set("__Host-planner_oauth", oauthCookie);
    expect(outcome(await browser.request(callbackPath))).toBe("expired");
  });

  it("expires a sign-in that takes longer than ten minutes", async () => {
    const browser = new Browser();
    const start = await browser.request("/api/auth/google/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    clock += 601_000;
    expect(outcome(await browser.request(`/api/auth/google/callback?state=${state}&code=c`))).toBe("expired");
  });

  it("refuses an ID token whose nonce belongs to another sign-in", async () => {
    const browser = new Browser();
    const start = await browser.request("/api/auth/google/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    nextGoogleToken = () => google.sign(idClaims("https://accounts.google.com", "google-client", "g", "someone-elses-nonce"));
    expect(outcome(await browser.request(`/api/auth/google/callback?state=${state}&code=c`))).toBe("failed");
  });

  it("sends the browser back with a failure when Google's token endpoint cannot be reached", async () => {
    const browser = new Browser();
    const start = await browser.request("/api/auth/google/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    tokenEndpointFailure = new Error("network down");
    const response = await browser.request(`/api/auth/google/callback?state=${state}&code=c`);
    expect(response.status).toBe(303);
    expect(outcome(response)).toBe("failed");
  });

  it("gives two first sign-ins racing with one new identity the same account", async () => {
    const browsers = [new Browser(), new Browser()];
    const tokens = new Map<string, string>();
    const callbacks: string[] = [];
    for (const [index, browser] of browsers.entries()) {
      const authorize = new URL((await browser.request("/api/auth/google/start")).headers.get("location")!);
      tokens.set(`code-${index}`, await google.sign(idClaims("https://accounts.google.com", "google-client", "new-sub", authorize.searchParams.get("nonce")!)));
      callbacks.push(`/api/auth/google/callback?state=${authorize.searchParams.get("state")}&code=code-${index}`);
    }
    nextGoogleToken = async () => tokens.get(tokenRequests[tokenRequests.length - 1]!.get("code")!)!;
    const results = await Promise.all(browsers.map((browser, index) => browser.request(callbacks[index]!)));
    expect(results.map(outcome)).toEqual(["signed-in", "signed-in"]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM identities").get()).toEqual({ n: 1 });
  });

  it("reports a cancelled sign-in", async () => {
    const browser = new Browser();
    const start = await browser.request("/api/auth/google/start");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    expect(outcome(await browser.request(`/api/auth/google/callback?state=${state}&error=access_denied`))).toBe("cancelled");
  });
});

describe("Sign in with Apple", () => {
  it("uses form_post and asks for no name or email", async () => {
    const start = await new Browser().request("/api/auth/apple/start");
    const url = new URL(start.headers.get("location")!);
    expect(url.searchParams.get("response_mode")).toBe("form_post");
    expect(url.searchParams.has("scope")).toBe(false);
  });

  it("signs in from Apple's cross-site POST", async () => {
    const browser = new Browser();
    expect(outcome(await browser.signInWithApple("a-sub"))).toBe("signed-in");
    expect(await (await browser.request("/api/auth/session")).json()).toMatchObject({ signedIn: true, providers: ["apple"] });
  });

  it("refuses a callback that is not a URL-encoded form, or is too large", async () => {
    for (const [body, type] of [
      ['{"id_token":"x"}', "application/json"],
      [`state=x&id_token=${"a".repeat(20_000)}`, "application/x-www-form-urlencoded"],
    ] as const) {
      const browser = new Browser();
      await browser.request("/api/auth/apple/start");
      const response = await browser.request("/api/auth/apple/callback", {
        method: "POST",
        body,
        headers: { "content-type": type },
        origin: "https://appleid.apple.com",
      });
      expect(outcome(response)).toBe("failed");
    }
  });

  it("refuses a token signed with Google's key as Apple's", async () => {
    const browser = new Browser();
    const start = await browser.request("/api/auth/apple/start");
    const authorize = new URL(start.headers.get("location")!);
    const token = await google.sign(idClaims("https://appleid.apple.com", "apple-services-id", "a", authorize.searchParams.get("nonce")!));
    const form = new URLSearchParams({ state: authorize.searchParams.get("state")!, id_token: token });
    const response = await browser.request("/api/auth/apple/callback", { method: "POST", body: form, origin: "https://appleid.apple.com" });
    expect(outcome(response)).toBe("failed");
  });
});

describe("linking", () => {
  it("links Apple to a Google account, and either signs in to the same account", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    expect(outcome(await browser.signInWithApple("a-sub", true))).toBe("linked");
    expect(await (await browser.request("/api/auth/session")).json()).toMatchObject({ providers: ["apple", "google"] });
    await new Browser().signInWithApple("a-sub");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
  });

  it("will not take over an identity that belongs to another account", async () => {
    await new Browser().signInWithApple("a-sub");
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    expect(outcome(await browser.signInWithApple("a-sub", true))).toBe("identity-in-use");
  });

  it("drops a link whose session ended before the provider answered", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const start = await browser.request(await browser.startPath("apple", true));
    const authorize = new URL(start.headers.get("location")!);
    await browser.write("/api/auth/signout", "POST");
    const token = await apple.sign(idClaims("https://appleid.apple.com", "apple-services-id", "a-sub", authorize.searchParams.get("nonce")!));
    const form = new URLSearchParams({ state: authorize.searchParams.get("state")!, id_token: token });
    const response = await browser.request("/api/auth/apple/callback", { method: "POST", body: form, origin: "https://appleid.apple.com" });
    expect(outcome(response)).toBe("expired");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM identities").get()).toEqual({ n: 1 });
  });

  it("does not link a second identity from the same provider", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    expect(outcome(await browser.signInWithGoogle("other-google-sub", true))).toBe("provider-already-linked");
  });

  it("needs a session to start linking, and sends the browser back with an outcome without one", async () => {
    const response = await new Browser().request("/api/auth/apple/start?link=1");
    expect(response.status).toBe(303);
    expect(outcome(response)).toBe("signed-out");
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get()).toEqual({ n: 0 });
  });

  it("starts no link when the browser carries another session than the one the app showed", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("account-a");
    const shown = await browser.sessionId();
    // Another tab signs this browser in to another account, replacing the shared cookie.
    await browser.signInWithGoogle("account-b");
    const now = await browser.sessionId();
    browser.cookies.set("__Host-planner_oauth", "a".repeat(43));

    for (const provider of ["google", "apple"]) {
      for (const query of [`?link=1&session=${shown}`, "?link=1&session=", "?link=1", `?link=1&session=${now}x`]) {
        const response = await browser.request(`/api/auth/${provider}/start${query}`);
        expect(response.status).toBe(303);
        expect(response.headers.get("location")).toBe(`${ORIGIN}/?account=session-changed`);
        // A sign-in another tab has under way keeps its transaction cookie.
        expect(response.headers.getSetCookie()).toEqual([]);
      }
    }
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_transactions").get()).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM identities").get()).toEqual({ n: 2 });

    // Chosen again for the account shown now, the link goes to that account.
    expect(outcome(await browser.signInWithApple("a-sub", true))).toBe("linked");
    expect(await (await browser.request("/api/auth/session")).json()).toMatchObject({ sessionId: now, providers: ["apple", "google"] });
  });

  it("links to the account it was chosen for when another tab signs in after the start", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("account-a");
    const chosen = browser.cookies.get("__Host-planner_session")!;
    const authorize = new URL((await browser.request(await browser.startPath("apple", true))).headers.get("location")!);
    const link = browser.cookies.get("__Host-planner_oauth")!;
    await browser.signInWithGoogle("account-b");
    browser.cookies.set("__Host-planner_oauth", link);
    const token = await apple.sign(idClaims("https://appleid.apple.com", "apple-services-id", "a-sub", authorize.searchParams.get("nonce")!));
    const form = new URLSearchParams({ state: authorize.searchParams.get("state")!, id_token: token });
    const response = await browser.request("/api/auth/apple/callback", { method: "POST", body: form, origin: "https://appleid.apple.com" });
    expect(outcome(response)).toBe("linked");
    expect(await (await browser.request("/api/auth/session")).json()).toMatchObject({ providers: ["google"] });
    browser.cookies.set("__Host-planner_session", chosen);
    expect(await (await browser.request("/api/auth/session")).json()).toMatchObject({ providers: ["apple", "google"] });
  });

  it("never passes the session ID in the address on to the provider, and the ID opens nothing without the cookie", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const id = await browser.sessionId();
    for (const provider of ["google", "apple"] as const) {
      const start = await browser.request(await browser.startPath(provider, true));
      expect(start.status).toBe(302);
      expect(start.headers.get("location")).not.toContain(id);
      expect(start.headers.get("referrer-policy")).toBe("no-referrer");
      expect(start.headers.get("cache-control")).toBe("no-store");
    }
    // Someone who has only the ID: as the header, as the address, and as the cookie itself.
    const stranger = new Browser();
    expect((await stranger.write("/api/account", "DELETE", id)).status).toBe(401);
    expect(outcome(await stranger.request(`/api/auth/apple/start?link=1&session=${id}`))).toBe("signed-out");
    stranger.cookies.set("__Host-planner_session", id);
    expect(await (await stranger.request("/api/auth/session")).json()).toEqual({ signedIn: false });
    expect((await stranger.write("/api/account", "DELETE", id)).status).toBe(401);
  });

  it("unlinks a provider but never the last one", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    await browser.signInWithApple("a-sub", true);
    expect((await browser.write("/api/account/identities/apple", "DELETE")).status).toBe(200);
    const last = await browser.write("/api/account/identities/google", "DELETE");
    expect(last.status).toBe(409);
    expect(await last.json()).toEqual({ error: "last-identity" });
  });
});

describe("sessions and account deletion", () => {
  it("lists sessions and revokes another device's", async () => {
    const phone = new Browser();
    const laptop = new Browser();
    await phone.signInWithGoogle("g-sub");
    await laptop.signInWithGoogle("g-sub");
    const { sessions } = (await laptop.request("/api/account/sessions").then((r) => r.json())) as { sessions: { id: string; current: boolean }[] };
    expect(sessions).toHaveLength(2);
    const other = sessions.find((s) => !s.current)!;
    expect((await laptop.write(`/api/account/sessions/${other.id}`, "DELETE")).status).toBe(200);
    expect(await (await phone.request("/api/auth/session")).json()).toEqual({ signedIn: false });
  });

  it("cannot revoke a session of another account", async () => {
    const mine = new Browser();
    const theirs = new Browser();
    await mine.signInWithGoogle("me");
    await theirs.signInWithGoogle("them");
    const { sessions } = (await theirs.request("/api/account/sessions").then((r) => r.json())) as { sessions: { id: string }[] };
    expect((await mine.write(`/api/account/sessions/${sessions[0]!.id}`, "DELETE")).status).toBe(404);
  });

  it("signs out", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    await browser.write("/api/auth/signout", "POST");
    expect(await (await browser.request("/api/auth/session")).json()).toEqual({ signedIn: false });
    // Signed out already: there is no session to name, and signing out again is not refused.
    expect((await browser.request("/api/auth/signout", { method: "POST" })).status).toBe(200);
  });

  it("ends a session after 90 days", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    clock += 90 * 86_400_000;
    expect(await (await browser.request("/api/auth/session")).json()).toEqual({ signedIn: false });
  });

  it("refuses cookie-authenticated writes from another origin", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    for (const origin of ["https://evil.example", null]) {
      expect((await browser.request("/api/account", { method: "DELETE", origin })).status).toBe(403);
      expect((await browser.request("/api/sync", { method: "POST", body: "{}", origin })).status).toBe(403);
    }
  });

  it("deletes the account with its identities, sessions, and synced records", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    await browser.signInWithApple("a-sub", true);
    await sync(browser, { deviceId: "d1", cursor: 0, changes: [change("cylinder", "r1", "1")] });
    expect((await browser.write("/api/account", "DELETE")).status).toBe(200);
    for (const table of ["users", "identities", "sessions", "planner_versions", "oauth_transactions"]) {
      expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    // The cookie stays, and names nothing.
    expect(await (await browser.request("/api/auth/session")).json()).toEqual({ signedIn: false });
  });

  it("takes the other apps' synced records of the account along, without naming their tables, and leaves other accounts alone", async () => {
    const them = new Browser();
    await them.signInWithGoogle("them");
    const me = new Browser();
    await me.signInWithGoogle("me");
    // Blender's migration is not here: a stand-in, with the reference to `users` every app's table needs.
    db.raw.exec("CREATE TABLE blender_stand_in (user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE)");
    db.raw.exec("INSERT INTO blender_stand_in SELECT id FROM users");
    // Choptima's table, as its own Worker fills it.
    for (const { id } of db.raw.prepare("SELECT id FROM users").all() as { id: string }[]) {
      db.raw.prepare("INSERT INTO record_versions (user_id, kind, record_id, hlc, device_id, deleted, body, received_at) VALUES (?, 'runRecord', 'r1', '1', 'd1', 0, '{}', 0)").run(id);
    }
    const mine = await accountId(me);
    const statements: string[] = [];
    const { prepare } = db;
    db.prepare = (sql) => {
      statements.push(sql);
      return prepare(sql);
    };
    expect((await me.write("/api/account", "DELETE")).status).toBe(200);
    expect(statements.filter((sql) => sql.includes("record_versions"))).toEqual([]);
    for (const table of ["record_versions", "blender_stand_in", "identities", "sessions"]) {
      const owners = db.raw.prepare(`SELECT user_id FROM ${table}`).all() as { user_id: string }[];
      expect(owners).toHaveLength(1);
      expect(owners[0]?.user_id).not.toBe(mine);
    }
  });
});

describe("a response that arrives after another tab replaced the cookie", () => {
  const OAUTH = "__Host-planner_oauth";
  const SESSION = "__Host-planner_session";
  const LIMITED = { limit: async () => ({ success: false }) };

  /** Starts a sign-in and returns what the provider would send back for it. */
  async function begin(browser: Browser, provider: "google" | "apple", subject: string) {
    const start = await browser.request(`/api/auth/${provider}/start`);
    const params = new URL(start.headers.get("location")!).searchParams;
    const state = params.get("state")!;
    const token =
      provider === "google"
        ? await google.sign(idClaims("https://accounts.google.com", "google-client", subject, params.get("nonce")!))
        : await apple.sign(idClaims("https://appleid.apple.com", "apple-services-id", subject, params.get("nonce")!));
    /** Sends the provider's return; the answer is not applied until `receive`. */
    const send = (): Promise<Response> => {
      nextGoogleToken = async () => token;
      if (provider === "google") return browser.send(`/api/auth/google/callback?state=${state}&code=c`);
      return postApple(browser, new URLSearchParams({ state, id_token: token }));
    };
    const finish = async (): Promise<Response> => {
      const response = await send();
      browser.receive(response);
      return response;
    };
    return { state, send, finish };
  }

  function postApple(browser: Browser, body: BodyInit, type?: string): Promise<Response> {
    return browser.send("/api/auth/apple/callback", {
      method: "POST",
      body,
      origin: "https://appleid.apple.com",
      ...(type === undefined ? {} : { headers: { "content-type": type } }),
    });
  }

  describe.each(["google", "apple"] as const)("a database that fails during a %s sign-in", (provider) => {
    /** The database, failing on the statements that match. */
    function failingDb(match: RegExp): Env["DB"] {
      return {
        prepare: (sql: string) => {
          if (match.test(sql)) throw new Error("D1 is not answering");
          return db.prepare(sql);
        },
        batch: (statements: Parameters<Env["DB"]["batch"]>[0]) => db.batch(statements),
      } as Env["DB"];
    }

    let logged: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { logged = vi.spyOn(console, "error").mockImplementation(() => undefined); });
    afterEach(() => { logged.mockRestore(); });

    it("ends as failed when the start cannot be stored", async () => {
      const response = await new Browser(makeEnv({ DB: failingDb(/INSERT INTO oauth_transactions/) })).request(`/api/auth/${provider}/start`);
      expect(response.status).toBe(303);
      expect(outcome(response)).toBe("failed");
      expect(response.headers.getSetCookie()).toEqual([]);
    });

    it("ends as failed when the callback fails before the account is touched, and can still complete", async () => {
      const browser = new Browser();
      const current = await begin(browser, provider, "sub");
      browser.setEnv(makeEnv({ DB: failingDb(/SELECT provider, state FROM oauth_transactions/) }));
      expect(outcome(await current.finish())).toBe("failed");
      browser.setEnv(makeEnv());
      expect(outcome(await current.finish())).toBe("signed-in");
    });

    it("ends as uncertain, not as nothing changed, when it fails once the account is being stored", async () => {
      const browser = new Browser();
      const current = await begin(browser, provider, "sub");
      browser.setEnv(makeEnv({ DB: failingDb(/INSERT INTO sessions/) }));
      const response = await current.finish();
      expect(response.status).toBe(303);
      expect(outcome(response)).toBe("uncertain");
      // The account was stored, so "nothing changed" would have been wrong; the browser is not signed in.
      expect(await db.prepare("SELECT COUNT(*) AS n FROM identities").first<{ n: number }>()).toEqual({ n: 1 });
      expect(response.headers.getSetCookie()).toEqual([]);
      // Only the error's own message is logged.
      expect(logged.mock.calls).toEqual([["sign-in error", "D1 is not answering"]]);
    });
  });

  describe.each(["google", "apple"] as const)("a refused callback, with a newer %s sign-in under way", (newer) => {
    it.each<[string, (browser: Browser, older: Record<"google" | "apple", Awaited<ReturnType<typeof begin>>>) => Promise<Response>, string]>([
      ["an older Google callback past the limit", async (b, older) => { b.setEnv(makeEnv({ AUTH_LIMITER: LIMITED })); return older.google.send(); }, "rate-limited"],
      ["an older Apple callback past the limit", async (b, older) => { b.setEnv(makeEnv({ AUTH_LIMITER: LIMITED })); return older.apple.send(); }, "rate-limited"],
      ["an older Google callback", (_b, older) => older.google.send(), "failed"],
      ["an older Apple callback", (_b, older) => older.apple.send(), "failed"],
      ["an older Google sign-in cancelled", (b, older) => b.send(`/api/auth/google/callback?state=${older.google.state}&error=access_denied`), "failed"],
      ["an older Apple sign-in cancelled", (b, older) => postApple(b, new URLSearchParams({ state: older.apple.state, error: "user_cancelled_authorize" })), "failed"],
      ["a Google callback with no state", (b) => b.send("/api/auth/google/callback?code=c"), "failed"],
      ["an Apple callback with no state", (b) => postApple(b, new URLSearchParams({ id_token: "t" })), "failed"],
      ["an Apple callback that is not a form", (b) => postApple(b, "{}", "application/json"), "failed"],
      ["an Apple callback that is too large", (b) => postApple(b, "a".repeat(20_000), "application/x-www-form-urlencoded"), "failed"],
    ])("%s leaves it to complete", async (_name, refused, expected) => {
      const browser = new Browser();
      const older = { google: await begin(browser, "google", "old-g"), apple: await begin(browser, "apple", "old-a") };
      const current = await begin(browser, newer, "new-sub");
      const cookie = browser.cookies.get(OAUTH);

      const response = await refused(browser, older);
      browser.receive(response);
      expect(outcome(response)).toBe(expected);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(browser.cookies.get(OAUTH)).toBe(cookie);

      browser.setEnv(makeEnv());
      expect(outcome(await current.finish())).toBe("signed-in");
      expect(db.raw.prepare("SELECT subject FROM identities").all()).toEqual([{ subject: "new-sub" }]);
    });
  });

  it.each(["google", "apple"] as const)("refuses a %s callback that carries the other provider's state, and uses nothing up", async (provider) => {
    const browser = new Browser();
    const current = await begin(browser, provider, "sub");
    const wrong =
      provider === "google"
        ? await postApple(browser, new URLSearchParams({ state: current.state, id_token: "t" }))
        : await browser.send(`/api/auth/google/callback?state=${current.state}&code=c`);
    expect(outcome(wrong)).toBe("failed");
    expect(outcome(await current.finish())).toBe("signed-in");
  });

  it("a callback that used up its own sign-in leaves one that started while the provider was asked", async () => {
    for (const provider of ["google", "apple"] as const) {
      const browser = new Browser();
      const first = await begin(browser, provider, "first");
      const answer = await first.send();
      expect(outcome(answer)).toBe("signed-in");
      const second = await begin(browser, provider, "second");
      browser.receive(answer);
      expect(outcome(await second.finish())).toBe("signed-in");
    }
  });

  it("a used-up sign-in stays used up though its cookie remains", async () => {
    for (const provider of ["google", "apple"] as const) {
      const browser = new Browser();
      const only = await begin(browser, provider, "sub");
      expect(outcome(await only.finish())).toBe("signed-in");
      expect(browser.cookies.has(OAUTH)).toBe(true);
      expect(outcome(await only.finish())).toBe("expired");
      // Two callbacks at once with one cookie: one gets it.
      const raced = await begin(browser, provider, "sub");
      expect((await Promise.all([raced.send(), raced.send()])).map(outcome).sort()).toEqual(["expired", "signed-in"]);
    }
  });

  it.each([
    ["sign-out", () => "/api/auth/signout", "POST"],
    ["account deletion", () => "/api/account", "DELETE"],
    ["ending this session", (id: string) => `/api/account/sessions/${id}`, "DELETE"],
  ] as const)("a delayed answer to %s leaves the session another tab signed in to", async (_name, path, method) => {
    const browser = new Browser();
    await browser.signInWithGoogle("account-a");
    const a = await browser.sessionId();
    const answer = await browser.send(path(a), { method, headers: { [SESSION_HEADER]: a } });
    expect(answer.status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });

    await browser.signInWithGoogle("account-b");
    const b = await browser.sessionId();
    browser.receive(answer);
    expect(answer.headers.getSetCookie()).toEqual([]);
    expect(b).not.toBe("");
    expect(await browser.sessionId()).toBe(b);
  });

  it.each([
    ["signed out", async (browser: Browser) => { await browser.write("/api/auth/signout", "POST"); }],
    ["revoked", async (browser: Browser) => { const id = await browser.sessionId(); await browser.write(`/api/account/sessions/${id}`, "DELETE", id); }],
    ["deleted with its account", async (browser: Browser) => { await browser.write("/api/account", "DELETE"); }],
    ["expired", async () => { clock += 90 * 86_400_000; }],
  ])("the cookie of a session that was %s is signed out everywhere, is never cleared, and is replaced by a sign-in", async (_name, end) => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const id = await browser.sessionId();
    const dead = browser.cookies.get(SESSION)!;
    await end(browser);
    expect(browser.cookies.get(SESSION)).toBe(dead);

    // Each names the dead session too, as a tab that still shows it would.
    const headers = { [SESSION_HEADER]: id };
    const answers: [Response, number][] = [
      [await browser.request("/api/auth/session"), 200],
      [await browser.request("/api/auth/signout", { method: "POST", headers }), 200],
      [await browser.request("/api/account/sessions"), 401],
      [await browser.request(`/api/account/sessions/${id}`, { method: "DELETE", headers }), 401],
      [await browser.request("/api/account/identities/google", { method: "DELETE", headers }), 401],
      [await browser.request("/api/account", { method: "DELETE", headers }), 401],
      [await browser.request("/api/sync", { method: "POST", body: JSON.stringify({ deviceId: "d", cursor: 0 }) }), 401],
    ];
    for (const [response, status] of answers) {
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(status === 200 ? { signedIn: false } : { error: "signed-out" });
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    const link = await browser.request(`/api/auth/apple/start?link=1&session=${id}`);
    expect(outcome(link)).toBe("signed-out");
    expect(link.headers.getSetCookie()).toEqual([]);

    expect(outcome(await browser.signInWithGoogle("g-sub"))).toBe("signed-in");
    expect(browser.cookies.get(SESSION)).not.toBe(dead);
    expect(await browser.sessionId()).not.toBe(id);
    expect(await (await browser.request("/api/auth/session")).json()).toMatchObject({ signedIn: true, providers: ["google"] });
  });
});

describe("account writes bound to the session the app showed", () => {
  it("refuses a write that names another session, or none, and changes nothing", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("account-a");
    const shown = await browser.sessionId();
    // Another tab signs this browser in to another account, replacing the shared cookie.
    await browser.signInWithGoogle("account-b");
    const now = await browser.sessionId();
    expect(now).not.toBe(shown);

    for (const [path, method] of [
      ["/api/account", "DELETE"],
      ["/api/account/identities/google", "DELETE"],
      [`/api/account/sessions/${now}`, "DELETE"],
      ["/api/auth/signout", "POST"],
    ] as const) {
      const stale = await browser.write(path, method, shown);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ error: "session-changed" });
      expect((await browser.request(path, { method })).status).toBe(409);
    }
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 2 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM identities").get()).toEqual({ n: 2 });
    expect(await browser.sessionId()).toBe(now);

    // Named correctly, the same write goes through, and deletes only the account the cookie names.
    expect((await browser.write("/api/account", "DELETE", now)).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 1 });
  });

  it("checks the session before the header, so a browser with no session hears signed-out", async () => {
    const response = await new Browser().request("/api/account", { method: "DELETE", headers: { [SESSION_HEADER]: "anything" } });
    expect(response.status).toBe(401);
  });
});

function change(kind: string, id: string, hlc: string, body: string | null = `{"v":1,"value":{"id":"${id}"}}`) {
  return body === null ? { kind, id, hlc, deleted: true } : { kind, id, hlc, deleted: false, body };
}

interface SyncResponse {
  accepted: number;
  cursor: number;
  more: boolean;
  changes: { kind: string; id: string; hlc: string; deviceId: string; deleted: boolean; body: string | null }[];
}

async function accountId(browser: Browser): Promise<string> {
  return ((await (await browser.request("/api/auth/session")).json()) as { accountId: string }).accountId;
}

/** A call as the client makes it: for the account it last saw signed in. */
async function call(browser: Browser, body: unknown, account?: string): Promise<Response> {
  return browser.request("/api/sync", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", [ACCOUNT_HEADER]: account ?? (await accountId(browser)) } });
}

async function sync(browser: Browser, body: unknown): Promise<SyncResponse> {
  const response = await call(browser, body);
  expect(response.status).toBe(200);
  return (await response.json()) as SyncResponse;
}

describe("sync transport", () => {
  it("needs a session", async () => {
    expect((await new Browser().request("/api/sync", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("delivers one device's versions to another, byte for byte, and not back to the sender", async () => {
    const phone = new Browser();
    await phone.signInWithGoogle("g-sub");
    const laptop = new Browser();
    await laptop.signInWithGoogle("g-sub");

    const body = '{"v":1,"value":{"id":"r1","reading":"1.10"}}';
    const pushed = await sync(phone, { deviceId: "phone", cursor: 0, changes: [change("cylinder", "r1", "0001", body)] });
    expect(pushed).toMatchObject({ accepted: 1, changes: [] });

    const pulled = await sync(laptop, { deviceId: "laptop", cursor: 0, changes: [] });
    expect(pulled.changes).toEqual([{ seq: 1, kind: "cylinder", id: "r1", hlc: "0001", deviceId: "phone", deleted: false, body }]);
    expect((await sync(laptop, { deviceId: "laptop", cursor: pulled.cursor, changes: [] })).changes).toEqual([]);
  });

  it("stores a retried push once", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const request = { deviceId: "d1", cursor: 0, changes: [change("savedPlanState", "e1", "0001"), change("savedPlan", "c1", "0002", null)] };
    await sync(browser, request);
    await sync(browser, request);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM planner_versions").get()).toEqual({ n: 2 });
  });

  it("refuses a version that reuses a stored key with other content, and stores nothing from that push", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    await sync(browser, { deviceId: "d1", cursor: 0, changes: [change("savedPlan", "c1", "0001", '"first"')] });
    const response = await call(browser, { deviceId: "d1", cursor: 0, changes: [change("savedPlan", "c2", "0002"), change("savedPlan", "c1", "0001", null)] });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "conflicting-version", conflicts: [{ kind: "savedPlan", id: "c1", hlc: "0001" }] });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM planner_versions").get()).toEqual({ n: 1 });
  });

  it("refuses a push that carries one key twice with different content, and stores nothing", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const response = await call(browser, { deviceId: "d1", cursor: 0, changes: [change("cylinder", "ok", "0001"), change("savedPlan", "c1", "0001", '"a"'), change("savedPlan", "c1", "0001", '"b"')] });
    expect(response.status).toBe(409);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM planner_versions").get()).toEqual({ n: 0 });
  });

  it("rolls back the whole push when a racing write took a key first", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const userId = (db.raw.prepare("SELECT id FROM users").get() as { id: string }).id;
    // Simulate the race: the row appears between the preflight check and the insert.
    const original = db.batch.bind(db);
    (db as { batch: typeof db.batch }).batch = async (statements) => {
      if (!(statements[0] as unknown as { sql: string }).sql.trimStart().startsWith("INSERT")) return original(statements);
      db.raw.prepare("INSERT INTO planner_versions (user_id, kind, record_id, hlc, device_id, deleted, body, received_at) VALUES (?, 'savedPlan', 'c1', '0001', 'd1', 0, '\"other\"', 0)").run(userId);
      (db as { batch: typeof db.batch }).batch = original;
      return original(statements);
    };
    const response = await call(browser, { deviceId: "d1", cursor: 0, changes: [change("cylinder", "ok", "0001"), change("savedPlan", "c1", "0001", '"mine"')] });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "conflicting-version", conflicts: [{ kind: "savedPlan", id: "c1", hlc: "0001" }] });
    expect(db.raw.prepare("SELECT record_id FROM planner_versions").all()).toEqual([{ record_id: "c1" }]);
  });

  it("refuses a streamed body over the limit without a content length", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const chunk = new TextEncoder().encode("x".repeat(65_536));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 40) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const response = await browser.request("/api/sync", { method: "POST", body, duplex: "half", headers: { [ACCOUNT_HEADER]: await accountId(browser) } } as RequestInit);
    expect(response.status).toBe(400);
    expect(sent).toBeLessThan(40);
  });

  it("keeps every version and decides between none of them", async () => {
    const a = new Browser();
    await a.signInWithGoogle("g-sub");
    await sync(a, { deviceId: "a", cursor: 0, changes: [change("settings", "settings", "0002", '"from a"')] });
    await sync(a, { deviceId: "b", cursor: 0, changes: [change("settings", "settings", "0001", '"from b"')] });
    const pulled = await sync(a, { deviceId: "c", cursor: 0, changes: [] });
    expect(pulled.changes.map((c) => c.body)).toEqual(['"from a"', '"from b"']);
  });

  it("keeps each account's records apart", async () => {
    const me = new Browser();
    await me.signInWithGoogle("me");
    const them = new Browser();
    await them.signInWithGoogle("them");
    await sync(them, { deviceId: "t", cursor: 0, changes: [change("cylinder", "secret", "1")] });
    expect((await sync(me, { deviceId: "m", cursor: 0, changes: [] })).changes).toEqual([]);
  });

  it("pages a long pull", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    for (let batch = 0; batch < 2; batch += 1) {
      const changes = Array.from({ length: 75 }, (_, i) => change("cylinder", `e${batch}-${i}`, "1"));
      await sync(browser, { deviceId: "writer", cursor: 0, changes });
    }
    const first = await sync(browser, { deviceId: "reader", cursor: 0, changes: [] });
    expect(first).toMatchObject({ more: true });
    expect(first.changes).toHaveLength(100);
    const second = await sync(browser, { deviceId: "reader", cursor: first.cursor, changes: [] });
    expect(second).toMatchObject({ more: false });
    expect(second.changes).toHaveLength(50);
  });

  it("ends a page before it grows past its size in bytes, and always moves on", async () => {
    const browser = new Browser(makeEnv(), { pullPageBytes: 250 });
    await browser.signInWithGoogle("g-sub");
    // Three bytes each: 40 characters are 120 bytes. The fourth alone is larger than a page.
    const bodies = ["\u20ac".repeat(40), "\u20ac".repeat(40), "\u20ac".repeat(40), "x".repeat(400), "x"];
    await sync(browser, { deviceId: "writer", cursor: 0, changes: bodies.map((body, i) => change("savedPlan", `p${i}`, "1", body)) });
    const pages: string[][] = [];
    let cursor = 0;
    for (let more = true; more; ) {
      const page = await sync(browser, { deviceId: "reader", cursor, changes: [] });
      pages.push(page.changes.map(({ id }) => id));
      ({ cursor, more } = page);
    }
    expect(pages).toEqual([["p0", "p1"], ["p2"], ["p3"], ["p4"]]);
  });

  it.each([
    [{ deviceId: "", cursor: 0 }, "invalid-device"],
    [{ deviceId: "d", cursor: -1 }, "invalid-cursor"],
    [{ deviceId: "d", cursor: 0, changes: [null] }, "invalid-change"],
    [{ deviceId: "d", cursor: 0, changes: [{ kind: "cylinder", id: "x", deleted: true }] }, "invalid-change"],
    [{ deviceId: "d", cursor: 0, changes: Array.from({ length: 201 }, (_, i) => change("cylinder", `e${i}`, "1")) }, "too-many-changes"],
  ])("refuses a malformed request (%#: %s)", async (body, code) => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const response = await call(browser, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: code });
  });

  it.each([
    ["an unknown kind", change("drafts", "x", "1"), "invalid"],
    ["a body that is not text", { kind: "cylinder", id: "x", hlc: "1", deleted: false, body: { parsed: 1.0 } }, "invalid"],
    ["a deletion with a body", { kind: "cylinder", id: "x", hlc: "1", deleted: true, body: "{}" }, "invalid"],
    ["a deletion of a kind that has none", change("settings", "settings", "1", null), "invalid"],
    ["a deletion of a plan's state alone", change("savedPlanState", "x", "1", null), "invalid"],
    ["a record one byte too large", change("cylinder", "x", "1", "x".repeat(65_537)), "too-large"],
    ["a record too large in bytes though not in characters", change("cylinder", "x", "1", "\u20ac".repeat(21_846)), "too-large"],
    ["a plan's state one byte too large", change("savedPlanState", "x", "1", "x".repeat(65_537)), "too-large"],
    ["a saved plan one byte too large", change("savedPlan", "x", "1", "x".repeat(1_000_001)), "too-large"],
  ])("names the one entry it cannot store and stores nothing of the batch: %s", async (_name, entry, reason) => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const response = await call(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", "fine", "1"), entry] });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "entry-refused", entry: { kind: entry.kind, id: entry.id, hlc: "1" }, reason });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM planner_versions").get()).toEqual({ n: 0 });
  });

  it("takes bodies up to the limit of their kind", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const answer = await sync(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", "r", "1", "x".repeat(65_536)), change("savedPlan", "p", "1", "x".repeat(1_000_000)), change("savedPlanState", "p", "1")] });
    expect(answer.accepted).toBe(3);
  });

  it("refuses a call for another account than the one signed in, and one that names none, before it reads or returns anything", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("account-a");
    const a = await accountId(browser);
    await sync(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", "r1", "1")] });
    await browser.signInWithGoogle("account-b");
    await sync(browser, { deviceId: "other", cursor: 0, changes: [change("cylinder", "b1", "1")] });
    for (const body of [{ deviceId: "d", cursor: 0, changes: [change("cylinder", "r2", "1")] }, { deviceId: "d", cursor: 0, changes: [] }, "not json"]) {
      const response = await call(browser, body, a);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "account-changed" });
      const unnamed = await browser.request("/api/sync", { method: "POST", body: JSON.stringify(body) });
      expect(unnamed.status).toBe(409);
      expect(await unnamed.json()).toEqual({ error: "account-changed" });
    }
    expect(db.raw.prepare("SELECT record_id FROM planner_versions ORDER BY seq").all()).toEqual([{ record_id: "r1" }, { record_id: "b1" }]);
  });

  it("leaves out of a page only what the request carries, so two installations with one device id get each other's work", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const first = change("cylinder", "r1", "1");
    expect((await sync(browser, { deviceId: "same", cursor: 0, changes: [first] })).changes).toEqual([]);
    const copy = await sync(browser, { deviceId: "same", cursor: 0, changes: [change("cylinder", "r2", "2")] });
    expect(copy.changes.map(({ id }) => id)).toEqual(["r1"]);
    // Another device's version under the same key is not this request's.
    const other = await sync(browser, { deviceId: "other", cursor: 0, changes: [change("cylinder", "r1", "1", '"else"')] });
    expect(other.changes.map(({ id, body }) => [id, body])).toEqual([["r1", first.body], ["r2", change("cylinder", "r2", "2").body]]);
  });

  describe("a deletion", () => {
    const stored = () => db.raw.prepare("SELECT kind, record_id AS id, hlc, deleted FROM planner_versions ORDER BY seq").all();

    it("of a saved plan removes its versions and its state, and nothing of another", async () => {
      const browser = new Browser();
      await browser.signInWithGoogle("g-sub");
      await sync(browser, { deviceId: "a", cursor: 0, changes: [change("savedPlan", "gone", "1"), change("savedPlanState", "gone", "9"), change("savedPlan", "stays", "1"), change("savedPlanState", "stays", "2"), change("cylinder", "gone", "1")] });
      // The state in the same request goes too, whichever comes first.
      await sync(browser, { deviceId: "b", cursor: 0, changes: [change("savedPlanState", "gone", "3"), change("savedPlan", "gone", "5", null), change("savedPlanState", "gone", "10")] });
      expect(stored()).toEqual([
        { kind: "savedPlan", id: "stays", hlc: "1", deleted: 0 },
        { kind: "savedPlanState", id: "stays", hlc: "2", deleted: 0 },
        { kind: "cylinder", id: "gone", hlc: "1", deleted: 0 },
        { kind: "savedPlan", id: "gone", hlc: "5", deleted: 1 },
      ]);
    });

    it("of a cylinder removes its versions and nothing of a plan with the same id", async () => {
      const browser = new Browser();
      await browser.signInWithGoogle("g-sub");
      await sync(browser, { deviceId: "a", cursor: 0, changes: [change("cylinder", "gone", "1"), change("cylinder", "gone", "9"), change("savedPlanState", "gone", "2"), change("cylinder", "stays", "1")] });
      await sync(browser, { deviceId: "b", cursor: 0, changes: [change("cylinder", "gone", "5", null)] });
      expect(stored()).toEqual([
        { kind: "savedPlanState", id: "gone", hlc: "2", deleted: 0 },
        { kind: "cylinder", id: "stays", hlc: "1", deleted: 0 },
        { kind: "cylinder", id: "gone", hlc: "5", deleted: 1 },
      ]);
    });

    it("takes what is sent of the record afterwards, stores nothing of it, and refuses nothing", async () => {
      const browser = new Browser();
      await browser.signInWithGoogle("g-sub");
      await sync(browser, { deviceId: "a", cursor: 0, changes: [change("savedPlan", "p", "5", null), change("cylinder", "c", "5", null)] });
      const late = [change("savedPlan", "p", "9"), change("savedPlanState", "p", "9"), change("cylinder", "c", "9"), change("savedPlan", "p", "8", null), change("cylinder", "fine", "9")];
      const answer = await sync(browser, { deviceId: "b", cursor: 0, changes: late });
      expect(answer.accepted).toBe(late.length);
      // The deletion reaches the sender in the same answer.
      expect(answer.changes).toEqual([expect.objectContaining({ kind: "savedPlan", id: "p", deleted: true, body: null }), expect.objectContaining({ kind: "cylinder", id: "c", deleted: true })]);
      expect(stored().map((row) => [row.id, row.hlc, row.deleted])).toEqual([["p", "5", 1], ["c", "5", 1], ["fine", "9", 0]]);
      // And again, as a retry.
      expect((await sync(browser, { deviceId: "b", cursor: answer.cursor, changes: late })).accepted).toBe(late.length);
      expect(stored()).toHaveLength(3);
    });

    it("of one account leaves another's records alone", async () => {
      const [me, them] = [new Browser(), new Browser()];
      await me.signInWithGoogle("me");
      await them.signInWithGoogle("them");
      await sync(them, { deviceId: "t", cursor: 0, changes: [change("cylinder", "r", "1")] });
      await sync(me, { deviceId: "m", cursor: 0, changes: [change("cylinder", "r", "5", null)] });
      await sync(them, { deviceId: "t", cursor: 0, changes: [change("cylinder", "r", "6")] });
      expect(stored().filter((row) => row.deleted === 0)).toHaveLength(2);
    });
  });

  describe("a full account", () => {
    const used = () => (db.raw.prepare("SELECT bytes FROM planner_usage").get() as { bytes: number } | undefined)?.bytes;
    const held = () => (db.raw.prepare("SELECT SUM(512 + COALESCE(LENGTH(CAST(body AS BLOB)), 0)) AS bytes FROM planner_versions WHERE deleted = 0").get() as { bytes: number | null }).bytes ?? 0;
    const body = (bytes: number) => JSON.stringify("é".repeat((bytes - 2) / 2));
    const marks = () => [db.raw.prepare("SELECT marks FROM planner_usage").get()?.marks, db.raw.prepare("SELECT COUNT(*) AS marks FROM planner_versions WHERE deleted = 1").get()?.marks];
    const signedIn = async (accountBytes: number, accountMarks = 20_000) => {
      const browser = new Browser(makeEnv(), { accountBytes, accountMarks });
      await browser.signInWithGoogle("g-sub");
      return browser;
    };

    it("is counted in bytes, a retry once, and a deletion gives back what it removes", async () => {
      const browser = await signedIn(1_000_000);
      const push = { deviceId: "d", cursor: 0, changes: [change("savedPlan", "p", "1", body(1000)), change("savedPlanState", "p", "2", body(100)), change("cylinder", "c", "3", body(100))] };
      for (let again = 0; again < 2; again += 1) {
        await sync(browser, push);
        expect([used(), held()]).toEqual([1200 + 3 * 512, 1200 + 3 * 512]);
      }
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "p", "4", null)] });
      expect([used(), held()]).toEqual([100 + 512, 100 + 512]);
      expect(marks()).toEqual([1, 1]);
    });

    it("takes no plan past its limit, still takes a cylinder, a deletion, and a pull, and stores nothing it refuses", async () => {
      const browser = await signedIn(10_000);
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "p", "1", body(9000))] });
      const refused = await call(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "q", "2", body(1000)), change("cylinder", "c", "3")] });
      expect([refused.status, await refused.json()]).toEqual([507, { error: "storage-full", room: { plans: 488, small: 4_000_488, fills: 5_000_488 }, free: [] }]);
      expect([used(), held()]).toEqual([9512, 9512]);
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", "c", "3", body(1000))] });
      expect(used()).toBe(9512 + 1512);
      expect((await sync(browser, { deviceId: "e", cursor: 0, changes: [] })).changes).toHaveLength(2);
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "p", "4", null)] });
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "q", "5", body(1000))] });
      expect(used()).toBe(held());
    });

    it("keeps the last of the room for what is in cylinders and whether they are in use", async () => {
      // 100 bytes over what a name or a setting may use.
      const browser = await signedIn(-4_000_100);
      const push = async (...changes: ReturnType<typeof change>[]) => (await call(browser, { deviceId: "d", cursor: 0, changes })).status;
      const fields = (value: object) => JSON.stringify({ v: 1, fields: value });
      const fill = change("cylinder", "c", "1", fields({ fill: { s: "1", x: {} } }));
      const name = change("cylinder", "c", "2", fields({ name: { s: "2", x: "fill" } }));
      expect(await push(name)).toBe(507);
      expect(await push(change("settings", "s", "2", fields({ fill: { s: "2", x: 1 } })))).toBe(507);
      for (const odd of ["fill", "null", "[]", '{"v":1}', '{"v":1,"fields":null}']) expect(await push(change("cylinder", "c", "2", odd))).toBe(507);
      expect(await push(fill, name)).toBe(507);
      expect(held()).toBe(0);
      expect(await push(fill, change("cylinder", "c", "3", fields({ archive: { s: "3", x: true } })))).toBe(200);
      expect(used()).toBe(held());
    });

    it("is counted whatever stores or deletes, a Worker from before the count included", async () => {
      const browser = await signedIn(10_000);
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "p", "1", body(9000))] });
      db.raw.exec("INSERT INTO planner_versions (user_id, kind, record_id, hlc, device_id, deleted, body, received_at) SELECT user_id, 'savedPlan', 'x', '9', 'old', 0, 'abc', 0 FROM planner_versions");
      expect(used()).toBe(held());
      db.raw.exec("DELETE FROM planner_versions");
      expect(used()).toBe(0);
    });

    it("keeps one mark for a record however often it is deleted, and always takes a deletion", async () => {
      const browser = await signedIn(4_000);
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", "c", "1", body(1000))] });
      for (const [device, stamp] of [["d", "2"], ["e", "3"], ["e", "3"], ["f", "4"]]) await sync(browser, { deviceId: device, cursor: 0, changes: [change("cylinder", "c", stamp, null)] });
      await sync(browser, { deviceId: "g", cursor: 0, changes: [change("cylinder", "twice", "5", null), change("cylinder", "twice", "6", null)] });
      expect([used(), held(), ...marks()]).toEqual([0, 0, 2, 2]);
      // Over its limit, as after the limit was made smaller. A record it never had can still come from another device.
      const full = new Browser(makeEnv(), { accountBytes: -5_000_000 });
      await full.signInWithGoogle("g-sub");
      await sync(full, { deviceId: "g", cursor: 0, changes: [change("cylinder", "new", "7", null)] });
      expect((await call(full, { deviceId: "g", cursor: 0, changes: [change("cylinder", "other", "8")] })).status).toBe(507);
      await sync(full, { deviceId: "h", cursor: 0, changes: [change("cylinder", "new", "8")] });
      await sync(browser, { deviceId: "h", cursor: 0, changes: [change("cylinder", "new", "9")] });
      expect([used(), held(), ...marks()]).toEqual([0, 0, 3, 3]);
    });

    it("drops the oldest marks past their number, and no record", async () => {
      const browser = await signedIn(100_000, 3);
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", "stays", "1")] });
      for (let index = 0; index < 5; index += 1) await sync(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", `gone-${index}`, "2", null)] });
      expect(db.raw.prepare("SELECT record_id FROM planner_versions ORDER BY seq").all().map((row) => row.record_id)).toEqual(["stays", "gone-2", "gone-3", "gone-4"]);
      expect([used(), ...marks()]).toEqual([held(), 3, 3]);
    });

    it("is refused before anything is written, and a retry of what is stored is not", async () => {
      const browser = await signedIn(3_000);
      const push = { deviceId: "d", cursor: 0, changes: [change("savedPlan", "p", "1", body(2000))] };
      await sync(browser, push);
      const { batch } = db;
      let batches = 0;
      db.batch = (statements) => { batches += 1; return batch(statements); };
      expect((await call(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "q", "2", body(2000))] })).status).toBe(507);
      expect(batches).toBe(0);
      expect((await sync(browser, push)).accepted).toBe(1);
      expect([used(), held()]).toEqual([2512, 2512]);
      // A deletion beside it that frees nothing opens no way around that, and one that makes room does.
      const beside = (id: string) => ({ deviceId: "d", cursor: 0, changes: [change("savedPlan", id, "3", null), change("savedPlan", "q", "2", body(2000))] });
      batches = 0;
      expect((await call(browser, beside("none"))).status).toBe(507);
      expect(batches).toBe(0);
      expect((await sync(browser, beside("p"))).room).toEqual({ plans: 488, small: 4_000_488, fills: 5_000_488 });
      // What is there already, and what belongs to a deleted record, is named.
      const mixed = await call(browser, { deviceId: "d", cursor: 0, changes: [change("savedPlan", "q", "2", body(2000)), change("savedPlan", "p", "4"), change("savedPlan", "r", "5", body(2000))] });
      expect((await mixed.json() as { free: unknown }).free).toEqual([{ kind: "savedPlan", id: "q", hlc: "2" }, { kind: "savedPlan", id: "p", hlc: "4" }]);
    });

    it("goes with the account", async () => {
      const browser = await signedIn(10_000);
      await sync(browser, { deviceId: "d", cursor: 0, changes: [change("cylinder", "c", "1")] });
      expect((await browser.write("/api/account", "DELETE")).status).toBe(200);
      expect(used()).toBeUndefined();
    });
  });

  it("finds what a push touches by its key, never by reading all the account holds", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-sub");
    const statements = new Set<string>();
    const { prepare } = db;
    db.prepare = (sql) => {
      statements.add(sql);
      return prepare(sql);
    };
    await sync(browser, { deviceId: "d1", cursor: 0, changes: [change("cylinder", "r1", "0001", null), change("savedPlan", "c1", "0002")] });
    const versions = [...statements].filter((sql) => sql.includes("planner_versions") && !sql.startsWith("SELECT MAX(seq)")); // The highest is the index's last entry.
    expect(versions.length).toBeGreaterThanOrEqual(5);
    const plan = versions.flatMap((sql) => (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { readonly detail: string }[]).map((row) => row.detail));
    const touches = plan.filter((line) => /^(SEARCH|SCAN) (planner_versions|stored|gone)\b/.test(line));
    expect(touches.length).toBeGreaterThanOrEqual(6);
    expect(touches.filter((line) => line.startsWith("SCAN") || line.endsWith("(user_id=?)"))).toEqual([]);
    expect(plan.filter((line) => /^SEARCH gone\b/.test(line)).every((line) => line.includes("planner_versions_gone"))).toBe(true);
    expect(plan.filter((line) => line.includes("oldest"))).toEqual(["SEARCH oldest USING COVERING INDEX planner_versions_marks (user_id=?)"]);
  });
});

describe("a recent sign-in", () => {
  /** The whole trip to Google that confirms the account of the session `shown`. */
  async function confirmWithGoogle(browser: Browser, subject: string, shown: string, before: () => Promise<unknown> = async () => undefined): Promise<Response> {
    const start = await browser.request(`/api/auth/google/start?confirm=1&session=${shown}`);
    if (start.status !== 302) return start;
    const authorize = new URL(start.headers.get("location")!);
    expect(authorize.href).not.toContain(shown);
    await before();
    nextGoogleToken = () => google.sign(idClaims("https://accounts.google.com", "google-client", subject, authorize.searchParams.get("nonce")!));
    return browser.request(`/api/auth/google/callback?state=${authorize.searchParams.get("state")}&code=auth-code`);
  }
  const count = (table: string) => (db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const confirmed = async (browser: Browser) => ((await (await browser.request("/api/auth/session")).json()) as { confirmed?: boolean }).confirmed;

  it("is needed to link a method and to delete the account, and for nothing else", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-1");
    clock += 600_000;
    expect(await confirmed(browser)).toBe(true);
    clock += 1;
    expect(await confirmed(browser)).toBe(false);
    const refused = await browser.write("/api/account", "DELETE");
    expect([refused.status, await refused.json()]).toEqual([403, { error: "confirm-first" }]);
    expect(outcome(await browser.request(await browser.startPath("apple", true)))).toBe("confirm-first");
    expect([count("users"), count("identities"), count("oauth_transactions")]).toEqual([1, 1, 0]);
    expect((await browser.write("/api/auth/signout", "POST")).status).toBe(200);
  });

  it("puts a new session in the old one's place, and then the account can be deleted", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-1");
    const old = await browser.sessionId();
    clock += 86_400_000;
    expect(outcome(await confirmWithGoogle(browser, "g-1", old))).toBe("confirmed");
    expect(await browser.sessionId()).not.toBe(old);
    expect([await confirmed(browser), count("sessions"), count("users")]).toEqual([true, 1, 1]);
    expect(outcome(await browser.signInWithApple("a-1", true))).toBe("linked");
    expect((await browser.write("/api/account", "DELETE")).status).toBe(200);
    expect(count("users")).toBe(0);
  });

  it("is not given by another account's sign-in, nor by one nobody has, and makes no account", async () => {
    const [browser, other] = [new Browser(), new Browser()];
    await other.signInWithGoogle("g-2");
    await browser.signInWithGoogle("g-1");
    const shown = await browser.sessionId();
    clock += 86_400_000;
    for (const subject of ["g-2", "g-new"]) expect(outcome(await confirmWithGoogle(browser, subject, shown))).toBe("confirm-other");
    expect([await browser.sessionId(), await confirmed(browser), count("users"), count("sessions")]).toEqual([shown, false, 2, 2]);
  });

  it("is started only for the session shown, and not given once that one has ended", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-1");
    const shown = await browser.sessionId();
    expect(outcome(await confirmWithGoogle(browser, "g-1", `${shown}x`))).toBe("session-changed");
    expect(outcome(await confirmWithGoogle(new Browser(), "g-1", shown))).toBe("signed-out");
    expect(outcome(await confirmWithGoogle(browser, "g-1", shown, () => browser.write("/api/auth/signout", "POST")))).toBe("confirm-other");
    expect(count("sessions")).toBe(0);
  });

  /** The database, with `first` done just before the statements that match. */
  const racingDb = (match: RegExp, first: () => void): Env["DB"] => ({
    prepare: (sql: string) => {
      if (match.test(sql)) first();
      return db.prepare(sql);
    },
    batch: (statements: Parameters<Env["DB"]["batch"]>[0]) => db.batch(statements),
  }) as Env["DB"];

  it("brings back no session, and links nothing, when the session is ended at the last moment", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-1");
    browser.setEnv(makeEnv({ DB: racingDb(/INSERT INTO sessions/, () => { db.raw.exec("DELETE FROM sessions"); }) }));
    expect(outcome(await confirmWithGoogle(browser, "g-1", await browser.sessionId()))).toBe("confirm-other");
    expect(count("sessions")).toBe(0);
    browser.setEnv(makeEnv());
    await browser.signInWithGoogle("g-1");
    browser.setEnv(makeEnv({ DB: racingDb(/INTO identities/, () => { db.raw.exec("DELETE FROM sessions"); }) }));
    expect(outcome(await browser.signInWithApple("a-1", true))).toBe("signed-out");
    expect(count("identities")).toBe(1);
  });

  it("leaves one session when the old one cannot be deleted, and nothing of a sign-in under way when the account is", async () => {
    const browser = new Browser();
    await browser.signInWithGoogle("g-1");
    const shown = await browser.sessionId();
    db.raw.exec("CREATE TRIGGER stuck BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'stuck'); END");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(outcome(await confirmWithGoogle(browser, "g-1", shown))).toBe("uncertain");
    logged.mockRestore();
    expect([await browser.sessionId(), count("sessions")]).toEqual([shown, 1]);
    db.raw.exec("DROP TRIGGER stuck");
    await new Browser().request("/api/auth/google/start");
    await browser.request(`/api/auth/google/start?confirm=1&session=${shown}`);
    expect(count("oauth_transactions")).toBe(2);
    expect((await browser.write("/api/account", "DELETE")).status).toBe(200);
    expect(count("oauth_transactions")).toBe(1);
  });
});
