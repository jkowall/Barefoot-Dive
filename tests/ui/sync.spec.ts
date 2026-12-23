import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { choose, moreAction } from "./choose";
import { storedRecords } from "./records";

/**
 * Sync on screen, against a fake that keeps every version it is sent and gives it back, as the
 * Worker does. What the Worker itself does is tested in worker/devices.test.ts.
 */
interface Server {
  sync: boolean;
  accountId: string;
  signedIn: boolean;
  readonly versions: { seq: number; kind: string; id: string; hlc: string; deviceId: string; deleted: boolean; body: string | null }[];
  readonly calls: string[];
  offline: boolean;
  /** The next answer says that more is to come, and then the connection is gone. */
  breaksOff?: boolean;
  /** No room is left for anything new. */
  full?: boolean;
}
const server = (): Server => ({ sync: true, accountId: "a-1", signedIn: true, versions: [], calls: [], offline: false });

async function connect(context: BrowserContext, state: Server): Promise<void> {
  await context.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await context.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    state.calls.push(pathname);
    if (state.offline) return route.abort("internetdisconnected");
    const reply = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname === "/api/health") return reply({ ok: true, accounts: true, sync: state.sync, providers: ["google", "apple"] });
    if (pathname === "/api/auth/session") return reply(state.signedIn ? { signedIn: true, sessionId: "s", accountId: state.accountId, providers: ["google"] } : { signedIn: false });
    if (pathname === "/api/auth/signout") {
      state.signedIn = false;
      return reply({ signedIn: false });
    }
    if (pathname === "/api/account/sessions") return reply({ sessions: [{ id: "s", client: "web", createdAt: 1, lastSeenAt: 1, expiresAt: 2, current: true }] });
    if (!state.signedIn) return reply({ error: "signed-out" }, 401);
    const { deviceId, cursor, changes } = request.postDataJSON() as { deviceId: string; cursor: number; changes: Omit<Server["versions"][number], "seq" | "deviceId">[] };
    if (state.full && changes.length > 0) return reply({ error: "storage-full", room: { plans: 0, small: 0, fills: 0 }, free: [] }, 507);
    for (const change of changes) state.versions.push({ ...change, seq: state.versions.length + 1, deviceId });
    const more = state.breaksOff === true;
    if (more) Object.assign(state, { breaksOff: false, offline: true });
    return reply({ accepted: changes.length, cursor: Math.max(cursor, state.versions.length) + (more ? 1 : 0), more, now: Date.now(), changes: state.versions.filter((version) => version.seq > cursor) });
  });
}

const nav = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: true }).first().click();
const account = (page: Page): Locator => page.getByRole("dialog", { name: "Account", exact: true });
const menu = (page: Page): Locator => page.getByRole("dialog", { name: "Menu" });
async function openAccount(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^Menu/ }).click();
  await menu(page).getByRole("button", { name: /^Account/ }).click();
  return account(page);
}
async function addCylinder(page: Page, name: string): Promise<void> {
  await nav(page, "Tank bank");
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("textbox", { name: "Cylinder name" }).fill(name);
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await expect(page.locator(".bf-record").filter({ hasText: name })).toBeVisible();
  await expect(page.getByText(`${name} is now available in Tank Bank.`)).toBeVisible();
}
async function startSync(page: Page): Promise<void> {
  const dialog = await openAccount(page);
  await dialog.getByRole("button", { name: "Sync now" }).click();
  await expect(dialog.getByText("Waiting to be sent")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Close" }).click();
}
async function syncNow(page: Page): Promise<void> {
  const dialog = await openAccount(page);
  await dialog.getByRole("button", { name: "Sync now" }).click();
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Close" }).click();
}
async function editPressure(page: Page, psi: string): Promise<void> {
  await nav(page, "Tank bank");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Current pressure (psi)" }).fill(psi);
  await page.getByRole("button", { name: "Save cylinder" }).click();
}

test("sync starts by itself once signed in, and the sign-in says what that does", async ({ page, context }) => {
  const state = { ...server(), signedIn: false };
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  const before = await openAccount(page);
  await expect(before).toContainText("Once you sign in, this device syncs by itself");
  await expect(before).toContainText("A cylinder or saved plan deleted on one device is deleted on every device that syncs");
  await expect(before).not.toContainText("Signing in here does not copy");
  expect(state.calls).not.toContain("/api/sync");
  // The provider signs the diver in and sends them back.
  await context.route("**/api/auth/google/start", (route) => {
    state.signedIn = true;
    return route.fulfill({ status: 200, contentType: "text/html", body: "<script>location.replace('/?account=signed-in')</script>" });
  });
  await before.getByRole("button", { name: /Google/ }).click();
  const dialog = account(page);
  await expect(dialog).toContainText("Sync is not a backup.");
  await expect(dialog.getByText("Waiting to be sent")).toBeVisible();
  await expect.poll(() => state.versions.map((version) => version.kind)).toEqual(["cylinder"]);
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: /^Menu/ }).click();
  await expect(menu(page).getByRole("button", { name: /^Account/ })).toContainText(/Synced /);
});

test("somebody signed in already reads what syncing does before it starts, whatever the address says", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/?account=signed-in");
  const dialog = account(page);
  await expect(dialog).toContainText("Sync is not a backup.");
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  expect(state.calls).not.toContain("/api/sync");
  await dialog.getByRole("button", { name: "Sync now" }).click();
  await expect(dialog.getByText("Waiting to be sent")).toBeVisible();
  await expect.poll(() => state.calls).toContain("/api/sync");
});

test("a sign-in the diver turned back from starts no sync for whoever signs in next", async ({ page, context }) => {
  const state = { ...server(), signedIn: false };
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await context.route("**/api/auth/google/start", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<p>Google</p>" }));
  await (await openAccount(page)).getByRole("button", { name: /Google/ }).click();
  await expect(page.getByText("Google", { exact: true })).toBeVisible();
  // Meanwhile somebody signs in in another tab, and this one goes back without an answer.
  state.signedIn = true;
  await page.goto("/");
  const dialog = await openAccount(page);
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await page.waitForTimeout(500);
  expect(state.calls).not.toContain("/api/sync");
});

test("a sign-in that could not be read starts no sync at a later read, when somebody else can be signed in", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await page.evaluate(() => sessionStorage.setItem("barefoot-planner:sync-notice-shown", "true"));
  state.offline = true;
  await page.goto("/?account=signed-in");
  const dialog = account(page);
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
  state.offline = false;
  state.accountId = "a-2";
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await page.waitForTimeout(500);
  expect(state.calls).not.toContain("/api/sync");
});

test("the note at the sign-in counts for one read, also when the dialog is closed before it answers", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await page.evaluate(() => sessionStorage.setItem("barefoot-planner:sync-notice-shown", "true"));
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await context.route("**/api/auth/session", async (route) => { await held; await route.fallback(); });
  await page.goto("/?account=signed-in");
  await account(page).getByRole("button", { name: "Close" }).click();
  // Somebody else signs in in another tab.
  state.accountId = "a-2";
  const dialog = await openAccount(page);
  release();
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await page.waitForTimeout(500);
  expect(state.calls).not.toContain("/api/sync");
});

test("with sync off on the server, the dialog says as before that nothing is copied", async ({ page, context }) => {
  await connect(context, { ...server(), sync: false });
  await page.goto("/");
  const dialog = await openAccount(page);
  await expect(dialog).toContainText("Signing in here does not copy, back up, or sync anything from Planner.");
  await expect(dialog.getByRole("heading", { name: "Sync" })).toHaveCount(0);
});

test("a cylinder reaches the other device, and a change to it does not change the plan there until the diver takes it", async ({ page, context, browser }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  const other = await browser.newContext();
  await connect(other, state);
  const tablet = await other.newPage();
  await tablet.goto(page.url());
  await startSync(tablet);
  await nav(tablet, "Tank bank");
  await tablet.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
  await tablet.getByRole("button", { name: "Calculate plan" }).click();
  const status = (text: RegExp) => tablet.getByRole("status").filter({ hasText: text });
  await expect(status(/^Current$/)).toBeVisible();

  await editPressure(page, "2000");
  await syncNow(page);
  await syncNow(tablet);
  const notice = tablet.getByText("A cylinder in this plan changed on another device or in another tab");
  await expect(notice).toBeVisible();
  await expect(status(/^Current$/)).toBeVisible();
  await tablet.getByRole("button", { name: "Use the values in Tank Bank now" }).click();
  await expect(notice).toHaveCount(0);
  await expect(status(/^Source changed$/)).toBeVisible();
  await nav(tablet, "Tank bank");
  await expect(tablet.locator(".bf-record")).toContainText("2000 psi");
  await moreAction(tablet.locator(".bf-record"), "Delete");
  await expect(tablet.getByRole("dialog", { name: "Delete this cylinder?" })).toContainText("It is also deleted on your other devices that sync, and on the server.");
  await tablet.getByRole("button", { name: "Delete cylinder" }).click();
  await syncNow(tablet);
  await syncNow(page);
  await nav(page, "Tank bank");
  await expect(page.locator(".bf-record")).toHaveCount(0);
  await other.close();
});

test("a gas-only plan takes the mix that Tank Bank has now when the diver says so", async ({ page, context }) => {
  await connect(context, server());
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await page.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
  await choose(page.getByRole("group", { name: "Gas planning" }), "Gas only");
  const oxygen = page.getByRole("spinbutton", { name: "O₂ (%)" }).first();
  const before = await oxygen.inputValue();
  await page.getByRole("button", { name: "Use thirds" }).click();
  await page.getByRole("button", { name: "Calculate plan" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^Current$/ })).toBeVisible();

  await choose(page.getByRole("group", { name: "Plan workspace" }), "Setup");
  const other = await context.newPage();
  await other.goto(page.url());
  await nav(other, "Tank bank");
  await other.getByRole("button", { name: "Edit", exact: true }).click();
  await other.getByRole("spinbutton", { name: /O₂|Oxygen/ }).first().fill("25");
  await other.getByRole("button", { name: "Save cylinder" }).click();
  const use = page.getByRole("button", { name: "Use the values in Tank Bank now" });
  await expect(use).toBeVisible();
  await expect(oxygen).toHaveValue(before);
  await use.click();
  await expect(use).toHaveCount(0);
  await expect(oxygen).toHaveValue("25");
  await expect(page.getByRole("status").filter({ hasText: /^Current$/ })).toHaveCount(0);

  // A change made here does not reach the plan by itself either, and the diver can keep what it has.
  await nav(page, "Tank bank");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("spinbutton", { name: /O₂|Oxygen/ }).first().fill("28");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await nav(page, "Plan");
  await expect(page.getByText(/Tank Bank now has “.+”, O₂ 28%/)).toBeVisible();
  await expect(oxygen).toHaveValue("25");
  await page.getByRole("button", { name: "Keep the values in this plan" }).click();
  await expect(use).toHaveCount(0);
  await expect(oxygen).toHaveValue("25");
});

test("a cylinder is checked by the diver when the account changed before everything had come", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  // Set once the dialog has read the account: the next answer is the sync's.
  const open = await openAccount(page);
  await expect(open.getByRole("button", { name: "Sync now" })).toBeEnabled();
  state.breaksOff = true;
  await open.getByRole("button", { name: "Sync now" }).click();
  await expect.poll(() => state.offline).toBe(true);
  await expect(open.getByRole("button", { name: "Sync now" })).toBeEnabled();
  Object.assign(state, { offline: false, accountId: "a-2" });
  state.versions.length = 0;
  await page.reload();
  const dialog = await openAccount(page);
  await dialog.getByRole("button", { name: "Add this device's records to this account" }).click();
  await page.getByRole("dialog", { name: "Add this device's records to this account?" }).getByRole("button", { name: "Add them" }).click();
  await expect(dialog.getByText("Are the values of “Left twin” right?")).toBeVisible();
  await expect(dialog.getByText(/^Current pressure: \d+ psi$/)).toBeVisible();
  expect(state.versions).toEqual([]);
  await expect(page.locator(".bf-record")).toHaveCount(0);
  await dialog.getByRole("button", { name: "They are wrong" }).click();
  await expect(dialog.getByText("Correct “Left twin” in Tank Bank")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "They are wrong" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await nav(page, "Tank bank");
  const record = page.locator(".bf-record");
  await expect(record).toContainText("You said that these values are wrong.");
  await expect(record.getByRole("button", { name: "Use" })).toHaveCount(0);
  await editPressure(page, "1000");
  await syncNow(page);
  expect(state.versions).toEqual([]);
  await nav(page, "Tank bank");
  await record.getByRole("button", { name: "They are right" }).click();
  await expect(record).not.toContainText("You said that these values are wrong.");
  await syncNow(page);
  expect(state.versions).toHaveLength(1);
  await openAccount(page);
  await expect(dialog.getByText("Correct “Left twin” in Tank Bank")).toHaveCount(0);
});

/** A gas-only plan and a tool that took “Left twin”, which the diver then called wrong. */
async function callWrong(page: Page, context: BrowserContext): Promise<{ readonly dialog: Locator; readonly source: Locator; readonly result: Locator; readonly doubt: Locator }> {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  await nav(page, "Tank bank");
  await page.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
  await choose(page.getByRole("group", { name: "Gas planning" }), "Gas only");
  await nav(page, "Tools");
  await page.getByRole("button", { name: /^PPO₂/ }).click();
  const source = page.getByRole("combobox", { name: "Tank Bank source" });
  await source.selectOption({ index: 1 });
  const result = page.locator(".bf-tool-status");
  await expect(result).toHaveText("Live result");

  const dialog = await openAccount(page);
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  state.breaksOff = true;
  await dialog.getByRole("button", { name: "Sync now" }).click();
  await expect.poll(() => state.offline).toBe(true);
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Close" }).click();
  Object.assign(state, { offline: false, accountId: "a-2" });
  state.versions.length = 0;
  await openAccount(page);
  await dialog.getByRole("button", { name: "Add this device's records to this account" }).click();
  await page.getByRole("dialog", { name: "Add this device's records to this account?" }).getByRole("button", { name: "Add them" }).click();
  await dialog.getByRole("button", { name: "They are wrong" }).click();
  await expect(dialog.getByText("Correct “Left twin” in Tank Bank")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  return { dialog, source, result, doubt: page.getByText("The values of “Left twin” may be wrong") };
}

test("a gas-only plan and a tool stop trusting a cylinder that waits for the diver, and take what they say is right", async ({ page, context }) => {
  const { dialog, result, doubt } = await callWrong(page, context);
  await expect(doubt).toBeVisible();
  await expect(result).toHaveText("Check the cylinder first");
  await nav(page, "Plan");
  await expect(doubt).toBeVisible();
  await expect(page.getByRole("button", { name: "Check the cylinder first" })).toBeDisabled();
  await nav(page, "Tank bank");
  const record = page.locator(".bf-record");
  await expect(record).toContainText("Minimum pressure:");
  await record.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(record.getByRole("button", { name: "They are right" })).toBeDisabled();
  await openAccount(page);
  await expect(dialog.getByRole("button", { name: "They are right" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Close" }).click();
  await page.getByRole("spinbutton", { name: /O₂|Oxygen/ }).first().fill("25");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await record.getByRole("button", { name: "They are right" }).click();
  await expect(record.getByRole("button", { name: "Use", exact: true })).toBeVisible();
  await nav(page, "Plan");
  await expect(doubt).toHaveCount(0);
  await expect(page.getByText("“Left twin” changed in Tank Bank")).toBeVisible();
  await page.getByRole("button", { name: "Use the values in Tank Bank now" }).click();
  await expect(page.getByRole("spinbutton", { name: "O₂ (%)" }).first()).toHaveValue("25");
  await nav(page, "Tools");
  await expect(result).toHaveText("Check the cylinder first");
  await page.getByRole("button", { name: "Use the values in Tank Bank now" }).click();
  await expect(result).toHaveText("Live result");
  await expect(page.getByRole("spinbutton", { name: "O₂ fraction (%)" })).toHaveValue("25");
});

test("deleting a cylinder that was called wrong does not make its values right again", async ({ page, context }) => {
  const { result, doubt } = await callWrong(page, context);
  await nav(page, "Tank bank");
  await page.getByRole("button", { name: "More actions for Left twin" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete cylinder" }).click();
  await expect(page.locator(".bf-record")).toHaveCount(0);
  await nav(page, "Tools");
  await expect(doubt).toHaveCount(0);
  await expect(page.getByText("The cylinder that these values came from is not in Tank Bank any more")).toBeVisible();
  await expect(result).toHaveText("Check the cylinder first");
  await page.getByRole("button", { name: "I have checked them, use them" }).click();
  await expect(result).toHaveText("Live result");
  await nav(page, "Plan");
  const gone = page.getByText(/The cylinder that “.+” came from is not in Tank Bank any more/);
  await expect(gone).toBeVisible();
  await expect(page.getByRole("button", { name: "Check the cylinder first" })).toBeDisabled();
  await page.getByRole("button", { name: "I have checked them, use them" }).click();
  await expect(gone).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Calculate plan" })).toBeEnabled();
});

test("another tab shows a change at once and keeps its plan as it was", async ({ page, context }) => {
  await connect(context, server());
  await page.goto("/");
  await addCylinder(page, "Left twin");
  const tab = await context.newPage();
  await tab.goto("/");
  await nav(tab, "Tank bank");
  await tab.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
  await editPressure(page, "1500");
  const notice = tab.getByText("A cylinder in this plan changed on another device or in another tab");
  await expect(notice).toBeVisible();
  await nav(tab, "Tank bank");
  await expect(tab.locator(".bf-record")).toContainText("1500 psi");
  // A plan started from the cylinder as it is shown now has nothing older in it.
  await tab.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
  await expect(tab.getByText("Plan started")).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("a pressure saved in a tab with the older version is in the next plan here without a reload", async ({ page, context }) => {
  await connect(context, server());
  // Stands for that tab: it writes the old key, as that version does, and nothing else.
  await page.goto("/privacy-that-is-not-there.txt");
  const save = (currentPressureBar: number) => page.evaluate((pressure) => localStorage.setItem("barefoot-dive:tank-bank", JSON.stringify({ schemaVersion: 1, records: [{
    id: "cylinder-1", name: "Left twin", waterVolumeL: 24, workingPressureBar: 232, currentPressureBar: pressure, maximumPPO2: 1.4, role: "bottom", archived: false, revision: 1,
    createdAt: "2026-10-01T08:00:00.000Z", updatedAt: "2026-10-01T08:00:00.000Z", gas: { id: "air", name: "Air", oxygen: 0.21, helium: 0, role: "bottom" },
  }] })), currentPressureBar);
  await save(200);
  const tab = await context.newPage();
  await tab.goto("/");
  await nav(tab, "Tank bank");
  await expect(tab.locator(".bf-record")).toContainText("2901 psi");
  await save(65);
  await expect(tab.locator(".bf-record")).toContainText("943 psi");
  await tab.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
  await expect(tab.getByText("Plan started")).toBeVisible();
  await expect(tab.getByText("A cylinder in this plan changed on another device or in another tab")).toHaveCount(0);
});

test("a pressure from the older version that is not taken is named in every tab until the diver answers", async ({ page, context }) => {
  await connect(context, server());
  await page.goto("/privacy-that-is-not-there.txt");
  const save = (currentPressureBar: number) => page.evaluate((pressure) => localStorage.setItem("barefoot-dive:tank-bank", JSON.stringify({ schemaVersion: 1, records: [{
    id: "cylinder-1", name: "Left twin", waterVolumeL: 24, workingPressureBar: 232, currentPressureBar: pressure, maximumPPO2: 1.4, role: "bottom", archived: false, revision: 1,
    createdAt: "2026-10-01T08:00:00.000Z", updatedAt: "2026-10-01T08:00:00.000Z", gas: { id: "air", name: "Air", oxygen: 0.21, helium: 0, role: "bottom" },
  }] })), currentPressureBar);
  await save(200);
  const tab = await context.newPage();
  await tab.goto("/");
  await editPressure(tab, "2500");
  await save(65);
  const notice = (one: Page) => one.getByText("An older version of Planner in another tab changed “Left twin”");
  await expect(notice(tab)).toBeVisible();
  // That tab is loaded again, and runs this version now.
  await page.goto("/");
  await expect(notice(page)).toBeVisible();
  await page.getByRole("button", { name: "I have checked them" }).click();
  await expect(notice(page)).toHaveCount(0);
  await expect(notice(tab)).toHaveCount(0);
});

test("an editor that was open while another tab changed the pressure asks which one to keep", async ({ page, context }) => {
  await connect(context, server());
  await page.goto("/");
  await addCylinder(page, "Left twin");
  const tab = await context.newPage();
  await tab.goto("/");
  await nav(tab, "Tank bank");
  const pressure = tab.getByRole("spinbutton", { name: "Current pressure (psi)" });
  const edit = tab.getByRole("button", { name: "Edit", exact: true });
  const save = tab.getByRole("button", { name: "Save cylinder" });
  const question = tab.getByText("This cylinder changed on another device or in another tab while you edited it");
  await edit.click();
  await editPressure(page, "1500");
  await expect(tab.locator(".bf-record")).toContainText("1500 psi");
  // Nothing typed yet that the other tab changed too.
  await expect(question).toHaveCount(0);
  await pressure.fill("2500");
  await expect(question).toBeVisible();
  await expect(tab.getByText(/Current pressure: 1500 psi stored/)).toBeVisible();
  await expect(save).toBeDisabled();
  await tab.getByRole("button", { name: "Load the stored values" }).click();
  await expect(pressure).toHaveValue("1500");
  await expect(question).toHaveCount(0);

  await pressure.fill("2400");
  await editPressure(page, "1400");
  await expect(question).toBeVisible();
  await tab.getByRole("button", { name: "Keep what I typed" }).click();
  await save.click();
  await expect(tab.locator(".bf-record")).toContainText("2400 psi");
});

test("what was deleted while another account was signed in is deleted from this one only when asked", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  state.accountId = "a-2";
  await page.reload();
  await expect(page.getByRole("button", { name: "Menu, sync needs your attention" })).toBeVisible();
  await nav(page, "Tank bank");
  await moreAction(page.locator(".bf-record"), "Delete");
  await page.getByRole("button", { name: "Delete cylinder" }).click();
  await expect(page.locator(".bf-record")).toHaveCount(0);
  state.accountId = "a-1";
  await page.reload();
  const dialog = await openAccount(page);
  const question = dialog.getByText("1 record deleted around the time another account was signed in");
  await expect(question).toBeVisible();
  await expect(dialog.getByRole("listitem").filter({ hasText: "Left twin" })).toBeVisible();
  expect(state.versions.filter((version) => version.deleted)).toEqual([]);
  await dialog.getByRole("button", { name: "Keep them in this account" }).click();
  await expect(question).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await nav(page, "Tank bank");
  await expect(page.locator(".bf-record")).toHaveCount(1);
});

test("a browser that lost the records says so, and opens the old copy only when asked", async ({ page, context }) => {
  await connect(context, server());
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await page.goto("/privacy-that-is-not-there.txt");
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const gone = indexedDB.deleteDatabase("barefoot-planner-records");
    gone.onsuccess = () => resolve();
    gone.onerror = () => reject(new Error("still there"));
  }));
  await page.goto("/");
  await expect(page.getByText("This browser no longer has your latest saved cylinders")).toBeVisible();
  await nav(page, "Tank bank");
  await expect(page.getByText("Tank Bank unavailable")).toBeVisible();
  await page.getByRole("button", { name: "Open the old copy" }).click();
  await nav(page, "Tank bank");
  await expect(page.getByText("Tank Bank is empty")).toBeVisible();
  await addCylinder(page, "Right twin");
});

test("what changed while another account was signed in waits for the diver's word", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await startSync(page);
  state.accountId = "a-2";
  await page.reload();
  await expect(page.getByRole("button", { name: "Menu, sync needs your attention" })).toBeVisible();
  await addCylinder(page, "Theirs");
  state.accountId = "a-1";
  await page.reload();
  const dialog = await openAccount(page);
  await expect(dialog.getByText("1 record changed around the time another account was signed in")).toBeVisible();
  await expect(dialog.getByRole("listitem").filter({ hasText: /^Theirs \(Gas: .*Current pressure: / })).toBeVisible();
  await expect(dialog).not.toContainText("everything the server had");
  expect(state.versions).toEqual([]);
  await dialog.getByRole("button", { name: "Add to this account" }).click();
  await expect.poll(() => state.versions.length).toBe(1);
  await expect(dialog.getByText("changed around the time")).toHaveCount(0);
  await expect(dialog).toContainText("everything the server had");
});

test("a cylinder another account changed says so in Tank Bank, and goes back to this account's version when asked", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  await expect.poll(() => state.versions.length).toBe(1);
  await nav(page, "Tank bank");
  const shown = await page.locator(".bf-record").getByText(/^\d+ psi$/).first().textContent();
  state.accountId = "a-2";
  await page.reload();
  await expect(page.getByRole("button", { name: "Menu, sync needs your attention" })).toBeVisible();
  await editPressure(page, "1500");
  // Shown once it is stored. A reload before that would drop it.
  await expect(page.locator(".bf-record")).toContainText("1500 psi");
  state.accountId = "a-1";
  await page.reload();
  await nav(page, "Tank bank");
  await expect(page.locator(".bf-record")).toContainText("Changes to this cylinder are on this device only");
  // Two tabs plan with what is discarded next.
  const tab = await context.newPage();
  await tab.goto("/");
  for (const one of [page, tab]) {
    await nav(one, "Tank bank");
    await one.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
    await expect(one.getByText("Plan started")).toBeVisible();
  }
  const dialog = await openAccount(page);
  const discard = async () => {
    await dialog.getByRole("button", { name: "Discard" }).click();
    await page.getByRole("dialog", { name: "Discard the changes to “Left twin”?" }).getByRole("button", { name: "Discard the changes" }).click();
  };
  // Without a connection the account's version could not come, so what is here stays.
  await expect(dialog.getByRole("button", { name: "Discard" })).toBeEnabled();
  state.offline = true;
  await discard();
  await expect(dialog.getByText("The server did not answer.")).toBeVisible();
  await expect(dialog.getByText("changed around the time")).toBeVisible();
  state.offline = false;
  await discard();
  await expect(dialog.getByText("changed around the time")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  for (const one of [page, tab]) {
    await expect(one.getByText("Plan started")).toBeVisible();
    await expect(one.getByText("A cylinder in this plan changed on another device or in another tab")).toHaveCount(0);
    await expect(one.getByText("1500 psi")).toHaveCount(0);
    // The pressure in the plan is another one now, and the plan says so until the diver checked it.
    const notice = one.getByText("What this plan had for “Left twin” was discarded.");
    await expect(notice).toBeVisible();
    await one.getByRole("button", { name: "I have checked it" }).click();
    await expect(notice).toHaveCount(0);
  }
  await nav(page, "Tank bank");
  await expect(page.locator(".bf-record")).toContainText(shown!);
  await expect(page.locator(".bf-record")).not.toContainText("on this device only");
  expect(state.versions).toHaveLength(1);
});

test("a plan names its cylinder when discarding a name brings another device's pressure", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  await expect.poll(() => state.versions.length).toBe(1);
  state.accountId = "a-2";
  await page.reload();
  await expect(page.getByRole("button", { name: "Menu, sync needs your attention" })).toBeVisible();
  await nav(page, "Tank bank");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("textbox", { name: "Cylinder name" }).fill("Theirs");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await expect(page.locator(".bf-record")).toContainText("Theirs");
  state.accountId = "a-1";
  await page.reload();
  await nav(page, "Tank bank");
  await expect(page.locator(".bf-record")).toContainText("on this device only");
  await page.locator(".bf-record").getByRole("button", { name: "Use", exact: true }).click();
  await expect(page.getByText("Plan started")).toBeVisible();
  // Another device typed a pressure since.
  const [first] = state.versions;
  const body = JSON.parse(first!.body!) as { fields: { fill: { s: string; x: { currentPressureBar: number } } } };
  const hlc = first!.hlc.replace(/^\d+/, (time) => String(Number(time) + 1).padStart(time.length, "0"));
  body.fields.fill = { s: hlc, x: { ...body.fields.fill.x, currentPressureBar: 70 } };
  state.versions.push({ ...first!, seq: 2, hlc, deviceId: "tablet", body: JSON.stringify(body) });
  const dialog = await openAccount(page);
  await dialog.getByRole("button", { name: "Discard" }).click();
  await page.getByRole("dialog", { name: "Discard the changes to “Theirs”?" }).getByRole("button", { name: "Discard the changes" }).click();
  await expect(dialog.getByText("changed around the time")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByText("A cylinder in this plan changed on another device or in another tab")).toBeVisible();
  await nav(page, "Tank bank");
  await expect(page.locator(".bf-record")).toContainText("Left twin");
  await expect(page.locator(".bf-record")).toContainText("1015 psi");
});

test("signing out pauses sync, marks the menu button, and keeps the records", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  const dialog = await openAccount(page);
  await dialog.getByRole("button", { name: "Sign out" }).click();
  await expect(dialog).toContainText("Syncing is paused, because this browser is signed out.");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("button", { name: "Menu, sync needs your attention" })).toBeVisible();
  await expect(page.locator(".bf-record")).toHaveCount(1);
});

test("a sign-out that failed sends nothing by itself", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await context.route("**/api/auth/signout", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await page.goto("/");
  await startSync(page);
  const dialog = await openAccount(page);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeEnabled();
  const syncs = () => state.calls.filter((path) => path === "/api/sync").length;
  const before = syncs();
  const reads = state.calls.length;
  await dialog.getByRole("button", { name: "Sign out" }).click();
  await expect.poll(() => state.calls.length).toBeGreaterThan(reads);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeEnabled();
  // Longer than what was changed waits before it goes.
  await page.waitForTimeout(1_500);
  expect(syncs()).toBe(before);
});

test("offline is no error: the plan and the records work, and what changed waits", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  state.offline = true;
  const asked = state.calls.length;
  await addCylinder(page, "Right twin");
  await expect.poll(async () => (await storedRecords(page, "cylinder")).length).toBe(2);
  // It tries by itself a second after the change.
  await expect.poll(() => state.calls.length, { timeout: 15_000 }).toBeGreaterThan(asked);
  await expect(page.getByRole("button", { name: "Menu", exact: true })).toBeVisible();
  await expect(page.locator(".bf-warnings, .bf-callout")).toHaveCount(0);
  state.offline = false;
  await syncNow(page);
  await expect.poll(() => state.versions.length).toBe(2);
});

test("another account asks before it takes this device's records", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await addCylinder(page, "Left twin");
  await startSync(page);
  state.accountId = "a-2";
  state.versions.length = 0;
  await page.reload();
  const dialog = await openAccount(page);
  await dialog.getByRole("button", { name: "Add this device's records to this account" }).click();
  expect(state.versions).toEqual([]);
  await page.getByRole("dialog", { name: "Add this device's records to this account?" }).getByRole("button", { name: "Add them" }).click();
  await expect.poll(() => state.versions.length).toBe(1);
  await expect(dialog.getByRole("button", { name: "Sync now" })).toBeEnabled();
});

test("a full account says what does not go out, and marks the menu", async ({ page, context }) => {
  const state = server();
  await connect(context, state);
  await page.goto("/");
  await startSync(page);
  state.full = true;
  await addCylinder(page, "Left twin");
  await syncNow(page);
  const dialog = await openAccount(page);
  await expect(dialog.getByText(/Your account is full, and changes to your cylinders may not have been sent\. Your other devices may show earlier gases and pressures/)).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("button", { name: /^Menu.+/ })).toBeVisible();
  state.full = false;
  await syncNow(page);
  await openAccount(page);
  await expect(dialog.getByText(/Your account is full/)).toHaveCount(0);
  expect(state.versions).toHaveLength(1);
});
