# Backend: sign-in and sync transport

The Worker in `worker/` answers `/api/*`. It holds Google sign-in and Sign in with Apple, sessions, account linking and deletion, and a sync transport that stores record versions. It is a port of Barefoot Choptima's Worker, changed where Planner differs.

`AUTH_ENABLED` and `SYNC_ENABLED` in `wrangler.jsonc` switch sign-in and sync on; `"false"` and a deploy switch one off again. While one is off, its endpoints answer 503, except that sign-in starts and callbacks send the browser back to the app (303). The device's side of sync is in [sync.md](sync.md). Calculations never use this Worker, and nothing here is a backup.

The website asks `GET /api/health` once as it opens. While accounts are off, or nothing answers, the profile menu has no account row. When they are on, the row opens the Account dialog (`src/app/AccountDialog.tsx`, `src/auth/`): sign-in, linking and unlinking, sessions, sign-out, and account deletion. The app remembers in `barefoot-dive:accounts-on` that accounts were on, so the row stays while offline. The native apps have no sign-in and never ask.

## One account for three apps

Planner, Choptima, and Blender each have their own Worker, session cookie, and sync table, and all bind one D1 database, `barefoot`. Google and Apple give a person the same ID in every app of one owner, so the same provider finds the same account. For Apple that holds only if the Services IDs belong to one developer team. A person signs in once in each app.

- Choptima's repository owns `users`, `identities`, `sessions`, and `oauth_transactions`. Never create or alter them here.
- This repository owns `planner_versions` and `planner_usage`, created in `migrations/`. Its migration history is in `planner_migrations`, apart from Choptima's. A copy of Choptima's migrations is in `worker/testing/choptima-migrations/`, for the tests only.
- Never read or write another app's sync table, Choptima's `record_versions` included.
- Deleting the account deletes it for all three apps. The other apps' records go with the `users` row, through `ON DELETE CASCADE`, so this Worker never names their tables. `worker/worker.test.ts` checks it with both repositories' migrations applied, and with a stand-in for Blender's table, whose migration is not here. So each app's table must reference `users` with `ON DELETE CASCADE`: check the live schema before accounts go on.
- `sessions.app` names the app a session belongs to: `choptima`, `blender`, or `planner`. This Worker writes `planner`, and accepts only a session that says so or names no app, which it then names. Such a session can only be Planner's, since the token is hashed with the app's name. The list in the app covers all three and names the app where it is known.

## Layout

| Path | What it holds |
| --- | --- |
| `worker/index.ts` | Entry: `/api/health`, then the auth and sync routes |
| `worker/auth.ts` | Sign-in start and callbacks, linking, sessions, account deletion |
| `worker/providers.ts` | Google and Apple endpoints, authorize URLs, the Google code exchange |
| `worker/idToken.ts` | ID token verification (RS256 against the provider's key set) |
| `worker/sessions.ts` | Session creation and lookup |
| `worker/sync.ts` | `POST /api/sync` |
| `worker/env.ts` | Bindings and configuration, and the subset of the D1 API the Worker uses |
| `src/sync/transport.ts` | The kinds, limits, and shapes the Worker and the sync client share |
| `migrations/` | Planner's D1 schema; a released migration is never edited |
| `worker/testing/` | A D1 stand-in over Node's built-in SQLite and a test identity provider |

`wrangler.jsonc` runs the Worker first only for `/api/*` (`assets.run_worker_first`); every other path is a static asset, as before. The service worker never answers a navigation under `/api/` with the app (`navigateFallbackDenylist` in `vite.config.ts`). Without that, sign-in would break only for returning visitors.

## Endpoints

| Method and path | What it does |
| --- | --- |
| `GET /api/health` | `{ ok, accounts, sync, providers }`: whether each switch is on, and which providers are set up. The app offers only those |
| `GET /api/auth/google/start`, `GET /api/auth/apple/start` | Redirects to the provider. `?link=1&session=<id>` links the provider to the signed-in account instead of signing in, when `id` is the session the browser carries. `?confirm=1&session=<id>` signs in again to that session's account ([A recent sign-in](#a-recent-sign-in)) |
| `GET /api/auth/google/callback` | Google returns here with a code |
| `POST /api/auth/apple/callback` | Apple posts its ID token here (`response_mode=form_post`) |
| `GET /api/auth/session` | `{ signedIn, sessionId, accountId, providers }`. `accountId` is the account's random ID, which the sync client names in every call |
| `POST /api/auth/signout` | Ends this session |
| `GET /api/account/sessions` | This account's sessions in every Barefoot app, each with its `app`, and which one is current |
| `DELETE /api/account/sessions/:id` | Ends one session (another device's, or this one) |
| `DELETE /api/account/identities/:provider` | Unlinks a provider. The last one cannot be unlinked; deleting the account is the way out |
| `DELETE /api/account` | Deletes the account for all three Barefoot apps: its identities, its sessions, and every app's synced record versions |
| `POST /api/sync` | Pushes a device's changes and pulls other devices' changes after a cursor |

A callback ends with a 303 back to the app at `/?account=<outcome>`, where the outcome is one of `signed-in`, `linked`, `confirmed`, `confirm-other`, `cancelled`, `expired`, `failed`, `uncertain`, `identity-in-use`, `provider-already-linked`, `signed-out`, `session-changed`, or `rate-limited`.

A start is a full-page navigation, so it never answers with JSON either. A start that cannot go to the provider sends the browser back the same way: `unavailable` when the provider is not configured, `rate-limited` past the limit, `signed-out` for a link with no session, and `session-changed` for a link that names no session or another than the cookie carries, and `confirm-first` for a link without a recent sign-in. A refused start stores no transaction. It leaves the transaction cookie alone, because that may belong to a sign-in another tab has under way (see "Cookies are never cleared" below).

Starts and callbacks send the browser back whatever goes wrong, so a person never lands on a page of JSON. While `AUTH_ENABLED` is off they go to `/?account=unavailable`, on the address the browser is on, and every other account endpoint answers 503. When something fails unexpectedly, the outcome says what is known: `failed` when the failure came before the account was touched, so nothing changed, and `uncertain` when it came while the sign-in or link was being stored. A database write can be stored although its answer was lost, so the app then says that the result is not known and shows the account as the server now reports it.

Every write that ends or changes a session or the account (sign-out, ending a session, unlinking, deleting the account) carries the `X-Planner-Session` header: the session ID the app showed when the person chose the action. When the cookie now carries another session, as after another tab signed in to another account, the Worker refuses the write with 409 `session-changed` and changes nothing; the app reads the account again and asks for the action, and for a deletion its confirmation, again. A link is a navigation, which cannot carry a header, so its start names the session in the `session` query parameter under the same rule. A sign-out with no session needs no header. With no session, the other writes answer 401 before the header is read.

### A recent sign-in

Linking a sign-in method and deleting the account need a sign-in from the last ten minutes (`FRESH_SIGN_IN_MS` in `worker/sessions.ts`), by the session's `created_at`. Without one, a link start ends as `confirm-first`, `DELETE /api/account` answers 403 `confirm-first`, nothing changes, and the app offers "Sign in again first". `GET /api/auth/session` says in `confirmed` whether the sign-in is recent enough.

A start with `?confirm=1&session=<id>` is an ordinary trip to the provider, with the same checks as a sign-in. When the identity that comes back is linked to that session's account, a new session takes the old one's place, in one transaction, and the outcome is `confirmed`; the person then chooses the action again. Any other identity, or a session that was ended meanwhile, ends as `confirm-other`, changes nothing, and never makes an account. The transaction names the session by a hash at the start of its `state`, so nothing in Choptima's tables had to change, and a Worker without this rule takes it for an ordinary sign-in.

A link checks at its start, and its answer is due within ten minutes of that. Unlinking and ending a session need no recent sign-in. The provider decides whether it asks for a password: where the person is still signed in to Google or Apple, confirming can be a tap or two.

The app reads an account in two requests, `GET /api/auth/session` and then `GET /api/account/sessions`, and another tab can replace the cookie between them. The app shows the two together only when the list's current session is the session the first answer named. Otherwise it shows neither, says that the sign-in changed, and offers to read again. A session time past the range of a JavaScript Date is an answer the app cannot read, and an answer whose body has not arrived in full within the app's 10 second limit counts as no answer.

## Trust boundary

- **What the account holds.** A random user ID, the provider and subject ID of each linked sign-in, sessions, and the record versions each app synced. Planner adds no name, email address, or profile: Google is asked only for `openid`, and Apple for no scope. Choptima and Blender can add an email address to a linked sign-in, email choices, and shared settings. Planner reads and writes none of these, and deleting the account deletes them too.
- **Sign-in transactions.** Each start stores a single-use row with a random `state`, a random `nonce`, and for Google a PKCE verifier. The browser holds a random value in `__Host-planner_oauth` (Secure, HttpOnly, SameSite=None because Apple returns with a cross-site POST), and D1 stores only its SHA-256 hash, taken with this app's name. A callback must carry that cookie and the matching `state`, for the same provider, within ten minutes, once: the row is taken by a single delete that returns it, so two racing callbacks cannot both use it. The provider and `state` are checked before anything is deleted (for Apple, after its form is read, because the `state` is in it). A callback refused before that point, by the rate limit, by its form, or because its `state` is not the one the cookie's transaction holds, uses nothing up: the cookie may name a newer sign-in from another tab, which can still complete. The cookie holds one transaction, so of two sign-ins started in one browser only the newer can complete, and the older one's callback ends as `failed` or `expired`. A link records the session that started it, and is dropped if that session has ended by the time the provider answers.
- **ID tokens.** Verified in `worker/idToken.ts`: RS256 only (refuses `none` and any other algorithm), a key from the provider's key set by `kid`, issuer, the configured client ID as the only audience, expiry and issue time with 60 seconds of skew, and the nonce this Worker issued. The Google token is verified even though it arrives from Google's token endpoint. Key sets are cached by their `Cache-Control` max-age and fetched again early for an unknown key ID at most once a minute. An empty key set is never cached. A provider has 5 seconds to answer.
- **Sessions.** 32 random bytes in `__Host-planner_session` (Secure, HttpOnly, SameSite=Lax), 90 days from sign-in; D1 stores only the SHA-256 hash, taken with this app's name, so a session token of Choptima or Blender names no session here. Sign-in has never been on in Planner with another hash, so no session needs moving. A session ends when its row is deleted (sign-out, ending the session, deleting the account) or its 90 days pass.
- **Cookies are never cleared.** The tabs of a browser share both cookies, and an answer can arrive after another tab has replaced the cookie its request carried. A `Set-Cookie` acts on a name, never on "this value only", so an answer that cleared a cookie could sign out an account the person has just signed in to, or lose a sign-in under way. The `X-Planner-Session` check cannot prevent that, because it runs before the answer travels. So the Worker deletes the row and leaves the cookie. That holds for a read as well: one that finds a session cookie with no session answers signed out and does not clear it, because its answer can be late in the same way. The only answers that set a cookie are a start that goes to the provider and a completed sign-in, and each replaces the cookie of the same name.
  - **What it costs.** After sign-out the browser keeps a value that no longer authenticates anything, until the next sign-in replaces it or its own time runs out: 90 days from sign-in for a session, ten minutes for a transaction. It is still sent with requests to this site, and each account request that carries it costs one database lookup. Someone who can read the browser's cookie store can tell that a sign-in happened there. They cannot use the value: its row is gone, and a token is never issued twice. Every endpoint that needs a session treats such a cookie as no session at all.
  - **What it rests on.** Signing out is the deletion of the row. If the deletion fails, the request answers 500 and the app says that whether it was done is unconfirmed.
- **Cross-site writes.** Every cookie-authenticated write (sign-out, session and identity changes, account deletion, sync) needs the `Origin` header to equal `APP_ORIGIN`.
- **The account a write is for.** The browser shares one session cookie across its tabs, so an account write also names the session it was meant for (`X-Planner-Session`, above). A deletion confirmed for one account never deletes another that a second tab signed in to, and a link chosen for one account never starts for another. Once started, a link belongs to the session that chose it, also when another tab signs in before the provider answers.
- **The session ID in an address.** A link start carries the session ID in its URL, as `DELETE /api/account/sessions/:id` does in its path. The ID is a random UUID, separate from the session token: no lookup turns it into a session, the token cannot be derived from it, and every endpoint that reads it also needs the cookie of a session on the same account. The start's redirect is `no-store` and `no-referrer`, the address sent to the provider does not hold the ID, and invocation logs are off (below). A copy can still remain in the browser's own history, but every answer to a start is a redirect, so it does not stay in the address bar. So the ID alone reads nothing, signs nobody in, and changes nothing. One use is left: another site that knew it could send the signed-in browser to the start of a link, which any site could do when `?link=1` alone was enough, and the link would add whichever sign-in that browser then completes at the provider. Other sites cannot read the ID from this API, which sends no CORS headers.
- **One address.** The API answers on `APP_ORIGIN` only. At any other, a `workers.dev` address or a branch's preview, sign-in and sync are off, because it would reach the same live database. `wrangler.jsonc` switches those addresses off too.
- **Who starts a sign-in.** A start that another site caused, or that loads inside a page (`Sec-Fetch-Site`, `Sec-Fetch-Dest`), is sent back before anything is counted or stored. Safari before 16.4 does not send these headers, and nothing is refused there.
- **Rate limits.** `AUTH_LIMITER` (20 a minute per client IP) on sign-in starts and callbacks; `SESSION_LIMITER` (120 a minute per client IP) on other requests that carry a session cookie, before it is looked up; `SYNC_LIMITER` (60 a minute per account) on sync.
- **Request bodies.** Read as a stream and cut off at the limit: 16 KiB for Apple's form post, which must be URL-encoded, and 1,500,000 bytes for sync.
- **Races.** Inserts of identities ignore a conflict and read the outcome back, so two first sign-ins with one new identity end in one account, and unlinking checks the remaining count in the same statement, so the last sign-in method cannot be removed.
- **Logs.** Invocation logs are off in `wrangler.jsonc`, because they would record request URLs and a Google callback URL carries the code and state. An unexpected error logs only its message, never a request, a cookie, or a token.

## Sync transport

`POST /api/sync` takes `{ deviceId, cursor, changes }`, where each change is `{ kind, id, hlc, deleted, body }`, and returns `{ accepted, cursor, more, now, changes }`, with the server's time in `now`. Each returned change also has `seq`, its place in the account's sequence, and `deviceId`, the device that pushed it.

- The server stores every version it is sent and resolves nothing. Choosing between versions is the device's job.
- `body` is a string the device made. The server stores and returns it byte for byte and never parses it. A deletion (`deleted: true`) has no body.
- `kind` is one of `settings`, `cylinder`, `savedPlan`, `savedPlanState`. A saved plan is two records with one ID: the calculated plan, which never changes, and its title and archived state, which can.
- **The account a call is for.** Every call names it in the `X-Planner-Account` header. When the session's account is another, or the header is missing, the answer is 409 `account-changed`, before the body is read.
- **What an account may hold.** 50,000,000 bytes of Planner's records (`MAX_ACCOUNT_BYTES` in `src/sync/transport.ts`), about 85 of the largest plans measured and many times more ordinary ones. Each stored version of a record counts its body in bytes and 512 more for its row. `planner_usage` (migration `0002`) keeps the total of each account. Two triggers on `planner_versions` count, in the same transaction as the versions, so a retry adds nothing, a deletion gives back what it removes, and a Worker from before the count, after a rollback, is counted too. A push that would leave the account past the limit and larger than before is answered 507 `storage-full` with `room`, the bytes that still fit in a push with a saved plan (`plans`) in one without (`small`), and in one that only says what is in cylinders or whether they are in use (`fills`), and nothing of it is stored. One without a saved plan may pass the limit by 4,000,000 bytes, and one with only the gas, pressure, or archiving of cylinders (`fill` or `archive` in each body) by 5,000,000. So a full account still gets a new pressure to the other devices, and no name or setting can take the room for it. The refusal also names what of the push takes no room (`free`): versions that are stored already or belong to a deleted record. Every push is answered with the `room` left after it. A push that cannot fit is refused before anything is written, unless it holds deletions alone, and the check in the transaction covers one that races it. Deletions always go in, and a pull is never refused. Of a deleted record one mark stays, however often it is deleted, and also when the account has nothing of the record, because a device that has not heard of the deletion can still send it. Marks are counted by number and not against the limit. An account keeps its newest 20,000 (`MAX_ACCOUNT_MARKS`), about 10 MB, and a deletion past that drops the oldest. A device that has not synced since a dropped mark was made can then keep, or send back, that record. Blender and Choptima count their own.
- **Limits.** 200 changes and 1,500,000 bytes a call. A saved plan's body can hold 1,000,000 bytes, any other 65,536. D1 holds at most 2,000,000 bytes in a row or a bound value. Saved plans travel compressed: the largest plan measured, a cave plan of 1.85 MB, takes about 580,000 bytes that way. An entry that cannot be stored is named in a 422 `entry-refused` with the reason, and nothing of the push is stored.
- **Deletions reach the server.** Storing one removes that record's earlier versions, and for a saved plan its state. A live version sent afterwards is counted as accepted and not stored.
- **Pushing twice** stores nothing twice. A version that reuses a stored key with other content is refused with 409 and the conflicting keys, and nothing of the push is stored.
- **Clocks.** A push with a stamp more than ten minutes after the server's time is refused with 409 `clock-ahead` and the server's time, and nothing of it is stored. That is the one thing the server reads from a stamp.
- **Pages.** Every answer is a page of other devices' versions after the cursor: at most 100, and at most 4,000,000 bytes of bodies unless one version alone is larger. `more` says that another page waits. A page leaves out only what the same request carried.
- Lookups go by the table's key or an index. The tests check each plan on Node's SQLite; D1's own plans have not been read.

## Configuration

| Name | Kind | Value or source |
| --- | --- | --- |
| `DB` | D1 binding | `barefoot`, shared by the three apps |
| `AUTH_LIMITER`, `SYNC_LIMITER`, `SESSION_LIMITER` | Rate-limit bindings | Namespaces 1005, 1006, and 1007, which must be unused elsewhere in the account |
| `APP_ORIGIN` | Variable | `https://planner.barefootdive.app`; redirect URIs derive from it |
| `AUTH_ENABLED`, `SYNC_ENABLED` | Variables | `"true"`. Any other value turns each off, and sync also needs sign-in on |
| `GOOGLE_CLIENT_ID` | Variable | Planner's own client, "Planner web", in the `barefoot-choptima` Google Cloud project. Its secret is `GOOGLE_CLIENT_SECRET`, on this Worker only |
| `APPLE_SERVICES_ID` | Variable | `com.trimixblender.barefootplanner.web`, in Choptima's developer team and grouped with its primary App ID |
| `GOOGLE_CLIENT_SECRET` | Secret | Set by the owner: `npx wrangler secret put GOOGLE_CLIENT_SECRET` |

Sign-in works on `APP_ORIGIN` only. A branch build binds the live database too, so its code is as trusted as what runs live.

For local development, put `APP_ORIGIN=http://localhost:8787`, the two switches, and the client values in a git-ignored `.dev.vars`. Create the local tables with Choptima's migrations first (`npx wrangler d1 execute barefoot --local --file worker/testing/choptima-migrations/<file>`), then `npx wrangler d1 migrations apply barefoot --local`. Only the owner applies a migration with `--remote`.
