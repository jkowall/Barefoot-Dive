import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { choose, openSettings } from "./choose";

/**
 * The Account dialog. The preview server has no Worker, so by default `/api/health` is not the
 * Worker's answer and accounts read as not available, as in the app today. The other tests route
 * `/api/*` to a fake that answers as the Worker does (documentation/backend.md).
 */

interface FakeAccount {
  accounts: boolean;
  signedIn: boolean;
  /** The session the browser's cookie carries. Another tab signing in changes it. */
  sessionId: string;
  accountId: string;
  /** False once the sign-in is over ten minutes old. */
  confirmed?: boolean;
  /** When set, the next request to this "METHOD /path" is answered by it instead (once). */
  readonly once: Map<string, (route: Route) => Promise<void>>;
  providers: string[];
  /** The providers the Worker is set up for. */
  available: string[];
  sessions: { id: string; client: string; createdAt: number; lastSeenAt: number; expiresAt: number; current: boolean }[];
  /** Every request the fake answered, as "METHOD /path", with the Origin it carried. */
  readonly calls: { readonly call: string; readonly origin: string | null }[];
}

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 20, 15);

function signedInAccount(): FakeAccount {
  return {
    accounts: true,
    signedIn: true,
    sessionId: "s-this",
    accountId: "a-this",
    once: new Map(),
    providers: ["google"],
    available: ["google", "apple"],
    sessions: [
      { id: "s-this", client: "web", createdAt: now - 2 * DAY, lastSeenAt: now - 3_600_000, expiresAt: now + 88 * DAY, current: true },
      { id: "s-other", app: "blender", client: "web", createdAt: now - 10 * DAY, lastSeenAt: now - 5 * DAY, expiresAt: now + 80 * DAY, current: false },
    ],
    calls: [],
  };
}

/** Another tab signs this browser in to account B, replacing the shared cookie. */
function switchToAccountB(account: FakeAccount): void {
  account.sessionId = "s-b";
  account.accountId = "a-b";
  account.providers = ["apple"];
  account.sessions = [{ id: "s-b", client: "web", createdAt: now - DAY, lastSeenAt: now - DAY, expiresAt: now + 89 * DAY, current: true }];
}

async function fakeApi(page: Page, account: FakeAccount): Promise<void> {
  await page.route("**/api/**", async (route: Route, request: Request) => {
    const url = new URL(request.url());
    const method = request.method();
    account.calls.push({ call: `${method} ${url.pathname}${url.search}`, origin: await request.headerValue("origin") });
    const reply = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json; charset=utf-8", body: JSON.stringify(body) });
    const path = url.pathname;
    const override = account.once.get(`${method} ${path}`);
    if (override !== undefined) {
      account.once.delete(`${method} ${path}`);
      return override(route);
    }
    // Every account write names the session the screen showed; the Worker refuses another.
    const shown = await request.headerValue("x-planner-session");
    const write = method !== "GET" && !/\/start$/.test(path);
    if (path === "/api/health") return reply({ ok: true, accounts: account.accounts, sync: false, providers: account.accounts ? account.available : [] });
    if (!account.accounts) return reply({ error: "accounts-disabled" }, 503);
    const start = /^\/api\/auth\/(google|apple)\/start$/.exec(path);
    if (start !== null && method === "GET") {
      // The provider is skipped: the fake signs in or links at once and sends the browser back.
      const provider = start[1] ?? "";
      if (url.searchParams.get("confirm") === "1") {
        if (url.searchParams.get("session") !== account.sessionId) return route.fulfill({ status: 303, headers: { location: "/?account=session-changed" } });
        account.confirmed = true;
        return route.fulfill({ status: 303, headers: { location: "/?account=confirmed" } });
      }
      if (url.searchParams.get("link") === "1") {
        // As the Worker: a link starts only for the session the screen showed.
        if (url.searchParams.get("session") !== account.sessionId) return route.fulfill({ status: 303, headers: { location: "/?account=session-changed" } });
        if (!account.providers.includes(provider)) account.providers.push(provider);
        return route.fulfill({ status: 303, headers: { location: "/?account=linked" } });
      }
      account.signedIn = true;
      account.providers = [provider];
      account.sessions = signedInAccount().sessions.slice(0, 1);
      return route.fulfill({ status: 303, headers: { location: "/?account=signed-in" } });
    }
    if (path === "/api/auth/session") return reply(account.signedIn ? { signedIn: true, sessionId: account.sessionId, accountId: account.accountId, confirmed: account.confirmed !== false, providers: account.providers } : { signedIn: false });
    if (write && account.signedIn && shown !== account.sessionId) return reply({ error: "session-changed" }, 409);
    if (path === "/api/auth/signout" && method === "POST") {
      account.signedIn = false;
      return reply({ signedIn: false });
    }
    if (!account.signedIn) return reply({ error: "signed-out" }, 401);
    if (path === "/api/account" && method === "DELETE") {
      if (account.confirmed === false) return reply({ error: "confirm-first" }, 403);
      account.signedIn = false;
      account.providers = [];
      account.sessions = [];
      return reply({ deleted: true });
    }
    if (path === "/api/account/sessions" && method === "GET") return reply({ sessions: account.sessions });
    const session = /^\/api\/account\/sessions\/(.+)$/.exec(path);
    if (session !== null && method === "DELETE") {
      account.sessions = account.sessions.filter((entry) => entry.id !== session[1]);
      return reply({ revoked: true });
    }
    return reply({ error: "not-found" }, 404);
  });
}

async function openApp(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
}

const accountDialog = (page: Page) => page.getByRole("dialog", { name: "Account", exact: true });
const menuDialog = (page: Page) => page.getByRole("dialog", { name: "Menu" });

async function openAccount(page: Page): Promise<ReturnType<Page["getByRole"]>> {
  await page.getByRole("button", { name: /^Menu/ }).click();
  await menuDialog(page).getByRole("button", { name: /^Account/ }).click();
  return accountDialog(page);
}

test("with accounts off, the menu has no sign-in row, and only the health check is asked for", async ({ page }) => {
  const fake = { ...signedInAccount(), accounts: false };
  await fakeApi(page, fake);
  await openApp(page);
  await expect.poll(() => fake.calls.map((entry) => entry.call)).toEqual(["GET /api/health"]);
  await page.getByRole("button", { name: /^Menu/ }).click();
  await expect(menuDialog(page).getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await expect(menuDialog(page).getByRole("button", { name: /Account|Sign in/ })).toHaveCount(0);
  await expect(menuDialog(page)).not.toContainText(/account|sign in/i);
  expect(fake.calls).toHaveLength(1);
});

test("with no Worker to answer, the menu has no sign-in row", async ({ page }) => {
  const health = page.waitForResponse("**/api/health");
  await openApp(page);
  await (await health).finished();
  await page.getByRole("button", { name: /^Menu/ }).click();
  await expect(menuDialog(page).getByRole("button", { name: /^Account/ })).toHaveCount(0);
});

test("with accounts off, a stale sign-in address says so and offers nothing but Close", async ({ page }) => {
  await fakeApi(page, { ...signedInAccount(), accounts: false });
  await openApp(page);
  await page.goto("/?account=unavailable");
  await expect(accountDialog(page)).toContainText("Accounts are not available yet. The app works fully without one.");
  await expect(accountDialog(page).getByRole("button")).toHaveCount(1);
  await accountDialog(page).getByRole("button", { name: "Close" }).click();
  await expect(accountDialog(page)).toBeHidden();
});

test("once this device has heard accounts are on, the row stays while offline, and goes when they are switched off", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  const row = menuDialog(page).getByRole("button", { name: /^Account/ });
  await page.getByRole("button", { name: /^Menu/ }).click();
  await expect(row).toContainText("Signed in");
  fake.once.set("GET /api/health", (route) => route.abort("internetdisconnected"));
  await page.reload();
  await page.getByRole("button", { name: /^Menu/ }).click();
  await expect(row).toHaveText("Account");
  // Nothing answers there either, and that is not the same as accounts being off.
  fake.once.set("GET /api/health", (route) => route.abort("internetdisconnected"));
  await row.click();
  await expect(accountDialog(page)).toContainText("No answer from the account server");
  await accountDialog(page).getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: /^Menu/ }).click();
  await expect(row).toHaveText("Account");
  fake.accounts = false;
  await page.reload();
  await page.getByRole("button", { name: /^Menu/ }).click();
  await expect(row).toHaveCount(0);
});

test("signed out: signing in goes to the Worker and comes back to the dialog with one message", async ({ page }) => {
  const fake: FakeAccount = { ...signedInAccount(), signedIn: false, providers: [], sessions: [] };
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await expect(account).toContainText("An account is optional.");
  await expect(account).toContainText("Signing in here does not copy, back up, or sync anything from Planner.");
  await expect(account.getByRole("button", { name: "Sign in with Apple" })).toBeVisible();
  // No sign-in button is the primary action.
  await expect(account.locator(".bf-button--primary")).toHaveCount(0);

  await account.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(fake.calls.some((entry) => entry.call === "GET /api/auth/google/start")).toBe(true);
  const back = accountDialog(page);
  await expect(back.getByRole("alert")).toHaveText(/Signed in\./);
  await expect(accountDialog(page)).toContainText("Signed in to Planner on this browser.");
  await expect(back.getByRole("button", { name: "Link Apple" })).toBeVisible();

  // The address is clean, so a reload shows the account without the message.
  await page.reload();
  await openAccount(page);
  await expect(accountDialog(page)).toContainText("Signed in to Planner on this browser.");
  await expect(accountDialog(page).getByRole("alert")).toHaveCount(0);
});

test("an outcome in the address is shown once, then taken out of the address", async ({ page }) => {
  await fakeApi(page, { ...signedInAccount(), signedIn: false, providers: [], sessions: [] });
  await openApp(page);
  await page.goto("/?account=expired");
  await expect(page.getByRole("heading", { level: 2, name: "Account" })).toBeFocused();
  const account = accountDialog(page);
  await expect(account.getByRole("alert")).toHaveText(/took longer than 10 minutes or was started in another browser\. Nothing changed\./);
  await expect(account.locator('.bf-callout[data-tone="caution"]')).toHaveCount(1);
  expect(new URL(page.url()).search).toBe("");
  // Closed and opened again: the message is not shown again.
  await account.getByRole("button", { name: "Close" }).click();
  await openAccount(page);
  await expect(accountDialog(page)).toContainText("An account is optional.");
  await expect(accountDialog(page).getByRole("alert")).toHaveCount(0);
});

test("a start the Worker could not send to the provider comes back with an outcome the dialog shows", async ({ page }) => {
  await fakeApi(page, { ...signedInAccount(), signedIn: false, providers: [], sessions: [] });
  await openApp(page);
  await page.goto("/?account=rate-limited");
  const account = accountDialog(page);
  await expect(account.getByRole("alert")).toHaveText(/Too many sign-in attempts from this connection\. Nothing changed\./);
  await page.goto("/?account=unavailable");
  await expect(accountDialog(page).getByRole("alert")).toHaveText(/Sign-in with that provider is not available right now\. Nothing changed\./);
});

test("an address that starts with two slashes still opens the app and shows the outcome", async ({ page }) => {
  await fakeApi(page, { ...signedInAccount(), signedIn: false, providers: [], sessions: [] });
  await openApp(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}//example.org?account=cancelled`);
  await expect(accountDialog(page).getByRole("alert")).toHaveText(/Sign-in cancelled\./);
  expect(new URL(page.url()).origin).toBe(origin);
  expect(new URL(page.url()).pathname).toBe("/example.org");
  expect(new URL(page.url()).search).toBe("");
  expect(errors).toEqual([]);
});

test("signed in: linked methods, sessions with the current one marked, ending another session, and signing out", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await expect(accountDialog(page)).toContainText("Signed in to Planner on this browser.");
  const google = account.getByRole("listitem").filter({ hasText: "Google" });
  await expect(google).toContainText("Linked");
  await expect(account.getByRole("button", { name: "Unlink Google" })).toHaveCount(0);
  await expect(account).toContainText("The last sign-in method cannot be unlinked.");
  await expect(account.getByRole("listitem").filter({ hasText: "Apple" })).toContainText("Not linked");

  const sessions = account.getByRole("listitem").filter({ hasText: "Last used" });
  await expect(sessions).toHaveCount(2);
  await expect(sessions.filter({ hasText: "Planner, this browser" })).toHaveCount(1);
  await expect(sessions.filter({ hasText: "Planner, this browser" }).getByRole("button")).toHaveCount(0);
  await expect(sessions.filter({ hasText: "Blender" })).toHaveCount(1);
  await sessions.filter({ hasNotText: "Planner, this browser" }).getByRole("button", { name: "End this session" }).click();
  await expect(account.getByRole("alert")).toHaveText(/The session is ended\./);
  await expect(account.getByRole("listitem").filter({ hasText: "Last used" })).toHaveCount(1);
  // The pressed control is gone: the focus is on the dialog's heading.
  await expect(page.getByRole("heading", { level: 2, name: "Account", exact: true })).toBeFocused();

  await account.getByRole("button", { name: "Sign out" }).click();
  await expect(account.getByRole("alert")).toHaveText(/Signed out of Planner\. Records on this device stay\./);
  await expect(account.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Account", exact: true })).toBeFocused();

  // Every write carried the app's own origin, which the Worker checks.
  const origin = new URL(page.url()).origin;
  const writes = fake.calls.filter((entry) => !entry.call.startsWith("GET "));
  expect(writes.map((entry) => entry.call)).toEqual(["DELETE /api/account/sessions/s-other", "POST /api/auth/signout"]);
  expect(writes.every((entry) => entry.origin === origin)).toBe(true);
});

test("each result mounts its own alert, and the old controls stay out of reach until the account is read again", async ({ page }) => {
  const fake = signedInAccount();
  fake.sessions.push({ id: "s-third", client: "web", createdAt: now - 20 * DAY, lastSeenAt: now - 9 * DAY, expiresAt: now + 70 * DAY, current: false });
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  const others = account.getByRole("listitem").filter({ hasText: "Last used" }).filter({ hasNotText: "Planner, this browser" });
  await expect(others).toHaveCount(2);
  await others.first().getByRole("button", { name: "End this session" }).click();
  await expect(account.getByRole("alert")).toHaveText(/The session is ended\./);
  const first = await account.getByRole("alert").elementHandle();

  // The next read of the account is held: meanwhile the dialog says it is reading, offers nothing.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  fake.once.set("GET /api/health", async (route) => {
    await held;
    await route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({ ok: true, accounts: true, sync: false, providers: ["google", "apple"] }) });
  });
  await others.first().getByRole("button", { name: "End this session" }).click();
  await expect(account.getByRole("status")).toHaveText("Reading the account from the server again.");
  await expect(account.getByRole("button")).toHaveCount(1);
  await expect(account.getByRole("alert")).toHaveText(/The session is ended\./);
  // The same words, in a new alert.
  expect(await first?.evaluate((node) => node.isConnected)).toBe(false);
  release();
  await expect(account.getByRole("listitem").filter({ hasText: "Last used" })).toHaveCount(1);
  await expect(page.getByRole("heading", { level: 2, name: "Account", exact: true })).toBeFocused();
});

test("going back to a page the browser kept shows no old controls until the account is read again", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await account.getByRole("button", { name: "Delete the account" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete the account for all three apps?" });
  await expect(dialog).toBeVisible();
  switchToAccountB(fake);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  fake.once.set("GET /api/health", async (route) => {
    await held;
    await route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({ ok: true, accounts: true, sync: false, providers: ["google", "apple"] }) });
  });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(account.getByRole("status")).toHaveText("Reading the account from the server again.");
  await expect(account.getByRole("button")).toHaveCount(1);
  await expect(dialog).toHaveCount(0);
  release();
  // Account B, with its controls free and no confirmation left open from account A.
  await expect(account.getByRole("listitem").filter({ hasText: "Google" })).toContainText("Not linked");
  await expect(account.getByRole("button", { name: "Link Google" })).toBeEnabled();
  await expect(account.getByRole("button", { name: "Delete the account" })).toBeEnabled();
  await expect(dialog).toHaveCount(0);
});

test("a session that ends between the two reads shows the dialog signed out", async ({ page }) => {
  const fake = signedInAccount();
  fake.once.set("GET /api/account/sessions", (route) => route.fulfill({ status: 401, contentType: "application/json; charset=utf-8", body: JSON.stringify({ error: "signed-out" }) }));
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await expect(account.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  await expect(accountDialog(page)).not.toContainText("Signed in to Planner on this browser.");
});

test("a sign-in that changes between the two reads shows neither account, and can be read again", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  await expect.poll(() => fake.calls.some((entry) => entry.call === "GET /api/auth/session")).toBe(true);
  // The session read answers for account A; another tab signs in to B before the list is asked for.
  fake.once.set("GET /api/auth/session", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({ signedIn: true, accountId: "a-this", sessionId: "s-this", providers: ["google"] }) });
    switchToAccountB(fake);
  });
  const account = await openAccount(page);
  await expect(account).toContainText("The sign-in changed while the account was being read");
  await expect(accountDialog(page)).not.toContainText("Signed in to Planner on this browser.");
  await expect(account.getByRole("listitem")).toHaveCount(0);
  await expect(account.getByRole("button")).toHaveText(["", "Try again"]);
  await account.getByRole("button", { name: "Try again" }).click();
  await expect(account.getByRole("listitem").filter({ hasText: "Apple" })).toContainText("Linked");
  await expect(account.getByRole("listitem").filter({ hasText: "Google" })).toContainText("Not linked");
  await expect(account.getByRole("listitem").filter({ hasText: "Planner, this browser" })).toHaveCount(1);
  await expect(page.getByRole("heading", { level: 2, name: "Account", exact: true })).toBeFocused();
});

test("a session list with a time no date can hold reads as a list that failed, and the dialog stays up", async ({ page }) => {
  const fake = signedInAccount();
  fake.sessions[1] = { id: "s-other", client: "web", createdAt: 1e20, lastSeenAt: 1e20, expiresAt: 1e20, current: false };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await expect(account).toContainText("The list of sessions could not be read.");
  await expect(account.getByRole("button", { name: "Sign out" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("linking names the account shown; after another tab signed in to another account it links nothing and asks again", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await expect(account.getByRole("button", { name: "Link Apple" })).toBeVisible();
  switchToAccountB(fake);
  await account.getByRole("button", { name: "Link Apple" }).click();
  await expect(account.getByRole("alert")).toHaveText(/another tab since the account was shown, so nothing changed\. Check the account below and choose again\./);
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(fake.providers).toEqual(["apple"]);
  // The dialog shows account B now, and a link chosen for it goes through.
  await expect(account.getByRole("listitem").filter({ hasText: "Apple" })).toContainText("Linked");
  await account.getByRole("button", { name: "Link Google" }).click();
  await expect(account.getByRole("alert")).toHaveText(/The sign-in method is linked to the account that started the link\./);
  expect(fake.calls.map((entry) => entry.call).filter((call) => call.includes("/start"))).toEqual([
    "GET /api/auth/apple/start?link=1&session=s-this",
    "GET /api/auth/google/start?link=1&session=s-b",
  ]);
});

test("coming back from a provider while the server does not answer offers to ask again, not that accounts are off", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  fake.once.set("GET /api/health", (route) => route.abort("connectionreset"));
  await page.goto("/?account=uncertain");
  const account = accountDialog(page);
  await expect(account).toContainText("No answer from the account server");
  await expect(account).not.toContainText("Accounts are not available yet.");
  await account.getByRole("button", { name: "Try again" }).click();
  await expect(accountDialog(page)).toContainText("Signed in to Planner on this browser.");
});

test("a write whose answer is lost says the outcome is unconfirmed, and the dialog can be read again", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await expect(accountDialog(page)).toContainText("Signed in to Planner on this browser.");
  // The server ends the session, but the answer never arrives, and nor does the next health check.
  fake.once.set("DELETE /api/account/sessions/s-other", async (route) => {
    fake.sessions = fake.sessions.filter((entry) => entry.id !== "s-other");
    await route.abort("connectionreset");
  });
  fake.once.set("GET /api/health", (route) => route.abort("connectionreset"));
  await account.getByRole("button", { name: "End this session" }).click();
  await expect(account.getByRole("alert")).toHaveText(/did not answer, so whether this was done is unconfirmed\./);
  await expect(account).toContainText("No answer from the account server");
  await expect(account).not.toContainText("Accounts are not available yet.");
  await account.getByRole("button", { name: "Try again" }).click();
  await expect(accountDialog(page)).toContainText("Signed in to Planner on this browser.");
  await expect(account.getByRole("listitem").filter({ hasText: "Last used" })).toHaveCount(1);
});

test("a delete confirmed after another tab signed in to another account deletes nothing, and asks again", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await account.getByRole("button", { name: "Delete the account" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete the account for all three apps?" });
  await expect(dialog).toBeVisible();
  switchToAccountB(fake);
  await dialog.getByRole("button", { name: "Delete for all three apps" }).click();
  await expect(account.getByRole("alert")).toHaveText(/another tab since the account was shown, so nothing was done\./);
  expect(fake.signedIn).toBe(true);
  // The dialog shows account B now; deleting it takes a new confirmation.
  await expect(account.getByRole("listitem").filter({ hasText: "Apple" })).toContainText("Linked");
  await expect(dialog).toBeHidden();
  await account.getByRole("button", { name: "Delete the account" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Delete for all three apps" }).click();
  await expect(account.getByRole("alert")).toHaveText(/The account is deleted for all three Barefoot apps\./);
  expect(fake.calls.filter((entry) => entry.call === "DELETE /api/account")).toHaveLength(2);
});

test("an old sign-in is asked for again before a method is linked or the account is deleted", async ({ page }) => {
  const fake = Object.assign(signedInAccount(), { confirmed: false });
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  const question = account.getByText("Sign in again first");
  await account.getByRole("button", { name: "Link Apple" }).click();
  await expect(question).toBeVisible();
  await account.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toHaveCount(0);
  await account.getByRole("button", { name: "Delete the account" }).click();
  await expect(question).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Delete the account for all three apps?" })).toBeHidden();
  await expect(account.getByRole("button", { name: "Sign in again with Apple" })).toHaveCount(0);
  await account.getByRole("button", { name: "Sign in again with Google" }).click();
  await expect(account.getByRole("alert")).toHaveText(/You signed in again\. For the next 10 minutes/);
  await expect(question).toHaveCount(0);
  // It gets too old while the dialog is open: the server refuses, and the same is asked.
  await account.getByRole("button", { name: "Delete the account" }).click();
  fake.confirmed = false;
  await page.getByRole("dialog", { name: "Delete the account for all three apps?" }).getByRole("button", { name: "Delete for all three apps" }).click();
  await expect(question).toBeVisible();
  await expect(account.getByText("Nothing changed, because your last sign-in was not in the last 10 minutes.")).toBeVisible();
  expect(fake.signedIn).toBe(true);
  expect(fake.calls.map((entry) => entry.call).filter((call) => call.includes("/start"))).toEqual(["GET /api/auth/google/start?confirm=1&session=s-this"]);
});

test("deleting the account asks first, with no primary button and the focus on Cancel, and leaves what is on this device", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  await openSettings(page);
  await choose(page.getByRole("group", { name: "Cylinder pressure" }), "Bar");
  await page.getByRole("button", { name: "Done" }).click();
  const account = await openAccount(page);
  await account.getByRole("button", { name: "Delete the account" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete the account for all three apps?" });
  await expect(dialog).toContainText("for Planner, Choptima, and Blender: its sign-in methods, all its sessions, and every record that any of the three apps synced to it, and any email address and shared settings it holds. It cannot be undone.");
  await expect(dialog).toContainText("Records on this device stay as they are.");
  await expect(dialog.locator(".bf-button--primary")).toHaveCount(0);
  await expect(dialog.locator("[data-dialog-cancel]")).toBeFocused();

  // Cancel deletes nothing.
  await dialog.locator("[data-dialog-cancel]").click();
  await expect(dialog).toBeHidden();
  expect(fake.calls.some((entry) => entry.call === "DELETE /api/account")).toBe(false);

  await account.getByRole("button", { name: "Delete the account" }).click();
  await dialog.getByRole("button", { name: "Delete for all three apps" }).click();
  await expect(account.getByRole("alert")).toHaveText(/The account is deleted for all three Barefoot apps\. Records on this device stay\./);
  await expect(account.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  expect(fake.calls.filter((entry) => entry.call === "DELETE /api/account")).toHaveLength(1);
  await account.getByRole("button", { name: "Close" }).click();
  await openSettings(page);
  await expect(page.getByRole("group", { name: "Cylinder pressure" }).getByRole("radio", { name: "Bar" })).toBeChecked();
});

test("Escape in the delete confirmation closes only the confirmation, and then the dialog gives the focus back", async ({ page }) => {
  await fakeApi(page, signedInAccount());
  await openApp(page);
  const account = await openAccount(page);
  await account.getByRole("button", { name: "Delete the account" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete the account for all three apps?" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(account).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(account).toBeHidden();
  await expect(page.getByRole("button", { name: /^Menu/ })).toBeFocused();
});

for (const theme of ["Dark", "Sunlight"] as const) {
  test(`the dialog fits a phone in the ${theme} display`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await fakeApi(page, signedInAccount());
    await openApp(page);
    await openSettings(page);
    await choose(page.getByRole("group", { name: "Display", exact: true }), theme);
    await page.getByRole("button", { name: "Done" }).click();
    const account = await openAccount(page);
    await expect(account).toContainText("Signed in to Planner on this browser.");
    expect(await account.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    const box = (await account.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  });
}

test("a returning visitor's service worker leaves /api/ addresses to the server", async ({ page }) => {
  await openApp(page);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload();
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  // Any other unknown address gets the app from the service worker.
  expect((await page.goto("/elsewhere"))?.fromServiceWorker()).toBe(true);
  const back = await page.goto("/api/auth/google/callback?state=s&code=c");
  expect(back?.fromServiceWorker()).toBe(false);
});

test("signing in or linking asks first when work would be lost, and not when there is none", async ({ page }) => {
  const fake: FakeAccount = { ...signedInAccount(), signedIn: false, providers: [], sessions: [] };
  await fakeApi(page, fake);
  await openApp(page);
  const starts = () => fake.calls.filter((entry) => entry.call.includes("/start")).length;
  await page.getByRole("spinbutton", { name: "Time at target depth (min)" }).fill("26");
  const account = await openAccount(page);
  await account.getByRole("button", { name: "Sign in with Google" }).click();
  const question = page.getByRole("dialog", { name: "Leave without saving your work?" });
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
  expect(starts()).toBe(0);
  await account.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("spinbutton", { name: "Time at target depth (min)" })).toHaveValue("26");

  await openAccount(page);
  await account.getByRole("button", { name: "Sign in with Google" }).click();
  await question.getByRole("button", { name: "Leave without saving" }).click();
  await expect(account.getByRole("alert")).toHaveText(/Signed in\./);
  expect(starts()).toBe(1);
  // Back with a fresh start: nothing to lose, so linking goes straight on.
  await account.getByRole("button", { name: "Link Apple" }).click();
  await expect(account.getByRole("alert")).toHaveText(/is linked to the account/);
  expect(starts()).toBe(2);
});

test("only the providers the server is set up for are offered, and a linked one stays listed", async ({ page }) => {
  const fake: FakeAccount = { ...signedInAccount(), signedIn: false, available: ["google"] };
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await expect(account.getByRole("button", { name: "Sign in with Google" })).toBeVisible();
  await expect(account.getByRole("button", { name: /Apple/ })).toHaveCount(0);
  fake.signedIn = true;
  fake.providers = ["apple"];
  await account.getByRole("button", { name: "Close" }).click();
  await openAccount(page);
  await expect(account.getByRole("listitem").filter({ hasText: "Apple" })).toContainText("Linked");
  await expect(account.getByRole("button", { name: "Link Google" })).toBeVisible();
});

test("a link that says it signed in is not believed: accounts off stay off, and signed out stays signed out", async ({ page }) => {
  const fake = { ...signedInAccount(), accounts: false, signedIn: false, providers: [], sessions: [] };
  await fakeApi(page, fake);
  await openApp(page);
  await page.goto("/?account=signed-in");
  await expect(accountDialog(page)).toContainText("Accounts are not available yet.");
  await expect(accountDialog(page).getByRole("alert")).toHaveCount(0);
  fake.accounts = true;
  await page.goto("/?account=signed-in");
  await expect(accountDialog(page)).toContainText("An account is optional.");
  await expect(accountDialog(page).getByRole("alert")).toHaveCount(0);
  await page.goto("/?account=confirmed");
  await expect(accountDialog(page)).toContainText("An account is optional.");
  await expect(accountDialog(page).getByRole("alert")).toHaveCount(0);
});

test("an old sign-in with no method that works here says so", async ({ page }) => {
  const fake = Object.assign(signedInAccount(), { confirmed: false, available: ["apple"] });
  await fakeApi(page, fake);
  await openApp(page);
  const account = await openAccount(page);
  await account.getByRole("button", { name: "Delete the account" }).click();
  await expect(account.getByText("None of the methods linked to this account can be used here right now.")).toBeVisible();
  await expect(account.getByRole("button", { name: /^Sign in again with/ })).toHaveCount(0);
});

test("a connection that asks too often is told to wait, not that the server did not answer", async ({ page }) => {
  const fake = signedInAccount();
  await fakeApi(page, fake);
  await openApp(page);
  fake.once.set("GET /api/account/sessions", (route) => route.fulfill({ status: 429, contentType: "application/json", body: '{"error":"rate-limited"}' }));
  await openAccount(page);
  await expect(accountDialog(page)).toContainText("Too many requests. Wait a minute and try again.");
  await expect(accountDialog(page)).not.toContainText("No answer");
  await accountDialog(page).getByRole("button", { name: "Try again" }).click();
  await expect(accountDialog(page)).toContainText("Signed in to Planner on this browser.");
});

test("a first sign-in that comes back to no answer leaves the menu's row, to ask again later", async ({ page }) => {
  await fakeApi(page, signedInAccount());
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.route("**/api/health", (route) => route.abort("connectionreset"));
  await page.goto("/?account=signed-in");
  await expect(accountDialog(page)).toContainText("No answer from the account server");
  await accountDialog(page).getByRole("button", { name: "Close" }).click();
  await openAccount(page);
  await expect(accountDialog(page)).toContainText("No answer from the account server");
});
