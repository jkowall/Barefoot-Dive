/**
 * The Worker entry. Static assets are served by Workers Static Assets; this script runs first only
 * for /api/* (`assets.run_worker_first` in wrangler.jsonc).
 *
 * Sign-in and sync are off unless AUTH_ENABLED and SYNC_ENABLED are "true" (wrangler.jsonc), and off
 * at every address but the app's own: another one would reach the same live database.
 */
import type { Env } from "./env";
import { authEnabled, isAppAddress, routeAuth, type Deps } from "./auth";
import { error, json } from "./http";
import { clientId, PROVIDERS } from "./providers";
import { routeSync, syncEnabled } from "./sync";

export async function handle(request: Request, configured: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return configured.ASSETS.fetch(request);
  const env: Env = isAppAddress(configured, url.host) ? configured : { ...configured, AUTH_ENABLED: "false" };
  // An empty segment stays one, so that an address with one too many matches nothing.
  const path = url.pathname.split("/").slice(2);

  try {
    if (path.length === 1 && path[0] === "health" && request.method === "GET") {
      const accounts = authEnabled(env);
      // Only the providers this Worker is set up for, so that the app offers no other.
      return json({ ok: true, accounts, sync: syncEnabled(env), providers: accounts ? PROVIDERS.filter((provider) => clientId(env, provider) !== null) : [] });
    }
    return (await routeAuth(request, env, path, deps)) ?? (await routeSync(request, env, path, deps)) ?? error(404, "not-found");
  } catch (cause) {
    // No request data in the log: only the error's own message.
    console.error("api error", cause instanceof Error ? cause.message : "unknown");
    return error(500, "server-error");
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env, { now: Date.now, fetch: (input, init) => fetch(input, init) });
  },
};
