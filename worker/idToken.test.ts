import { beforeEach, describe, expect, it } from "vitest";
import { base64UrlEncode } from "./encoding";
import { clearKeyCache, verifyIdToken, type VerifyOptions } from "./idToken";
import { createTestProvider, type TestProvider } from "./testing/tokens";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const JWKS_URL = "https://keys.example/jwks";

let provider: TestProvider;
let fetches: number;

function options(overrides: Partial<VerifyOptions> = {}): VerifyOptions {
  return {
    jwksUrl: JWKS_URL,
    issuers: ["https://issuer.example"],
    audiences: ["client-1"],
    nonce: "nonce-1",
    now: NOW,
    fetcher: async () => {
      fetches += 1;
      return new Response(JSON.stringify(provider.jwks), { headers: { "cache-control": "max-age=600" } });
    },
    ...overrides,
  };
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { iss: "https://issuer.example", aud: "client-1", sub: "subject-1", nonce: "nonce-1", iat: NOW / 1000 - 10, exp: NOW / 1000 + 600, ...overrides };
}

beforeEach(async () => {
  clearKeyCache();
  fetches = 0;
  provider = await createTestProvider();
});

describe("verifyIdToken", () => {
  it("accepts a well-formed token and returns its subject", async () => {
    const result = await verifyIdToken(await provider.sign(claims()), options());
    expect(result).toMatchObject({ ok: true, subject: "subject-1" });
  });

  it("accepts an audience list only when the client is all there is in it", async () => {
    expect((await verifyIdToken(await provider.sign(claims({ aud: ["client-1"] })), options())).ok).toBe(true);
    expect(await verifyIdToken(await provider.sign(claims({ aud: ["other", "client-1"] })), options())).toEqual({ ok: false, reason: "audience" });
  });

  it.each([
    ["issuer", { iss: "https://evil.example" }],
    ["audience", { aud: "someone-else" }],
    ["expired", { exp: NOW / 1000 - 61 }],
    ["issued-in-future", { iat: NOW / 1000 + 120 }],
    ["nonce", { nonce: "replayed" }],
    ["nonce", { nonce: undefined }],
    ["subject", { sub: "" }],
  ])("refuses a token with a bad claim (%s)", async (reason, override) => {
    const result = await verifyIdToken(await provider.sign(claims(override)), options());
    expect(result).toEqual({ ok: false, reason });
  });

  it("refuses a token signed by a key outside the key set", async () => {
    const stranger = await createTestProvider(provider.kid);
    const result = await verifyIdToken(await stranger.sign(claims()), options());
    expect(result).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses a token whose payload was changed after signing", async () => {
    const [head, , signature] = (await provider.sign(claims())).split(".");
    const forged = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims({ sub: "victim" }))));
    const result = await verifyIdToken(`${head}.${forged}.${signature}`, options());
    expect(result).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses alg none and any algorithm other than RS256", async () => {
    const none = `${base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: "none", kid: provider.kid })))}.${base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims())))}.`;
    expect(await verifyIdToken(none, options())).toEqual({ ok: false, reason: "algorithm" });
    expect(await verifyIdToken(await provider.sign(claims(), { alg: "HS256" }), options())).toEqual({ ok: false, reason: "algorithm" });
  });

  it("refuses an unknown key ID", async () => {
    const result = await verifyIdToken(await provider.sign(claims(), { kid: "rotated-away" }), options());
    expect(result).toEqual({ ok: false, reason: "unknown-key" });
  });

  it("refuses malformed tokens", async () => {
    for (const token of ["", "a.b", "a.b.c.d", "!!.??.**", "x".repeat(20_000)]) {
      expect(await verifyIdToken(token, options())).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("reports an unreachable key set without accepting the token", async () => {
    const result = await verifyIdToken(await provider.sign(claims()), options({ fetcher: async () => new Response("", { status: 500 }) }));
    expect(result).toEqual({ ok: false, reason: "keys-unavailable" });
  });

  it("never lets one verification wait for another one's fetch, which a Worker cannot do", async () => {
    const token = await provider.sign(claims());
    const stuck = verifyIdToken(token, options({ fetcher: () => new Promise(() => undefined) }));
    expect((await verifyIdToken(token, options())).ok).toBe(true);
    void stuck;
  });

  it("keeps a new key when an older answer arrives after it", async () => {
    const old = await createTestProvider("old");
    let answerLate: (response: Response) => void = () => undefined;
    const late = verifyIdToken(await old.sign(claims()), options({ fetcher: () => new Promise<Response>((resolve) => { answerLate = resolve; }) }));
    const token = await provider.sign(claims());
    expect((await verifyIdToken(token, options())).ok).toBe(true);
    answerLate(Response.json(old.jwks));
    expect((await late).ok).toBe(true);
    expect((await verifyIdToken(token, options())).ok).toBe(true);
    expect(fetches).toBe(1);
  });

  it("does not put an empty key set in place of one that worked", async () => {
    const token = await provider.sign(claims());
    await verifyIdToken(token, options());
    const unknown = await provider.sign(claims(), { kid: "new" });
    expect(await verifyIdToken(unknown, options({ now: NOW + 61_000, fetcher: async () => Response.json({}) }))).toEqual({ ok: false, reason: "keys-unavailable" });
    expect((await verifyIdToken(token, options({ now: NOW + 62_000 }))).ok).toBe(true);
    expect(fetches).toBe(1);
  });

  it("reads max-age and not s-maxage", async () => {
    const token = await provider.sign(claims());
    const fetcher = async () => { fetches += 1; return Response.json(provider.jwks, { headers: { "cache-control": "public, s-maxage=0, Max-Age=600" } }); };
    await verifyIdToken(token, options({ fetcher }));
    await verifyIdToken(token, options({ fetcher, now: NOW + 500_000 }));
    expect(fetches).toBe(1);
  });

  it("caches the key set and refetches early for a new key ID at most once a minute", async () => {
    const token = await provider.sign(claims());
    await verifyIdToken(token, options());
    await verifyIdToken(token, options());
    expect(fetches).toBe(1);
    const unknown = await provider.sign(claims(), { kid: "new" });
    await verifyIdToken(unknown, options({ now: NOW + 1000 }));
    expect(fetches).toBe(1);
    await verifyIdToken(unknown, options({ now: NOW + 61_000 }));
    expect(fetches).toBe(2);
  });
});
