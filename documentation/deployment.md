# Web deployment

Barefoot Planner is deployed as a Cloudflare Worker that serves the generated `dist/` bundle and answers `/api/*`. Calculations, Tank Bank records, and saved plans stay in the browser unless a signed-in diver starts syncing ([backend.md](backend.md)).

## Repository configuration

- `wrangler.jsonc` names the `barefoot-planner` Worker, serves `dist/`, runs `worker/index.ts` for `/api/*` only, binds the shared D1 database and three rate limits, holds the two switches, and declares `planner.barefootdive.app` as its only Custom Domain. `barefootdive.app` and `www.barefootdive.app` belong to the Barefoot family site, which has its own repository and Worker.
- `public/_headers` applies the same security-header baseline as Barefoot Blender, plus the two Cloudflare Web Analytics hosts described below.
- Wrangler is pinned in `package.json`; `npm run check:deploy` validates the built upload without publishing it.
- `.github/workflows/ci.yml` runs `npm ci`, a high-severity `npm audit --omit=dev` gate, `npm run check`, the scientific `verify:*` suites, the Wrangler dry run, browser smoke, and the unsigned Android compile gate for pull requests and `main` pushes. It does not deploy or hold Cloudflare credentials.
- The macOS phone/tablet/desktop visual suite and the unsigned iOS compile gate run on a maintainer's Mac with `npm run check:mac`, before merging a change to rendered output, dependencies, or `ios/`. Pull requests do not run them, and nothing on GitHub blocks a merge without them, so record the result in the pull request. `.github/workflows/mac.yml` runs the same two checks on GitHub only when started by hand (uploading visual diffs on failure).
- `.github/dependabot.yml` opens weekly grouped npm and GitHub Actions updates, with all security fixes grouped into one pull request so lockfile changes do not conflict.

## Cloudflare Workers Builds

Cloudflare owns the deployment credential and connects directly to the GitHub repository. The connection belongs to the `barefoot-planner` Worker, whose production settings are:

| Setting | Value |
| --- | --- |
| Production branch | `main` |
| Root directory | `/` |
| Build command | `npm run check` |
| Deploy command | `npx wrangler d1 migrations apply barefoot-choptima --remote && npx wrangler deploy` |
| Non-production deploy command | `npx wrangler versions upload` |

A successful Cloudflare build from `main` promotes the resulting Worker version. Other branches upload versions but do not replace production. They get no address of their own, because every version binds the live database. No Cloudflare token, account identifier, or application secret belongs in the repository or client bundle.

## Move from barefootdive.app

The app was served as Barefoot Dive at `barefootdive.app` by a Worker named `barefoot-dive`. The owner makes the move in Cloudflare, in this order:

1. Disconnect Workers Builds from `barefoot-dive` before this configuration reaches `main`. While that connection exists, Workers Builds replaces the Worker name in `wrangler.jsonc` with `barefoot-dive`, so a build from `main` would deploy the new domain settings to the old Worker and remove its current domains.
2. Merge this configuration to `main`. Nothing deploys while no Worker is connected.
3. Create the `barefoot-planner` Worker from the repository with the settings above, which builds `main`, and verify `planner.barefootdive.app`. Do not connect it before the merge: an automated Wrangler deploy takes over a Custom Domain that another Worker holds, so a build of the old `main` would move `barefootdive.app` to the new Worker.
4. Leave `barefoot-dive` serving `barefootdive.app` and `www.barefootdive.app` until the family site takes those domains. A Custom Domain belongs to one Worker at a time.
5. The family site must serve its own `/sw.js` on both domains from the moment it takes them. That script replaces the old app's service worker, clears its caches, unregisters, and reloads open pages. Without it, returning visitors keep seeing the cached Barefoot Dive app, and a missing `/sw.js` does not remove it. The script lives in the family site's repository.

Browsers keep saved data per address. Tank Bank records, saved plans, and preferences saved at `barefootdive.app` stay in the browser under that address and do not appear at `planner.barefootdive.app`. An installed copy of the old app must be replaced by installing from the new address.

## Web analytics

Cloudflare Web Analytics is enabled for the domain with automatic setup, so Cloudflare injects `<script src="https://static.cloudflareinsights.com/beacon.min.js">` into served HTML. The CSP allows only what the beacon needs:

- `script-src`: `https://static.cloudflareinsights.com`
- `connect-src`: `https://cloudflareinsights.com`

No other directive is widened, and no `'unsafe-inline'` or wildcard is added. The beacon is not part of the `dist/` bundle or the native shells and reads no application data. Offline or installed-PWA launches may not report.

## Verification

Repository validation:

```sh
npm ci
npm run check
npm run check:deploy
```

After Cloudflare reports a successful production deployment, verify the custom domain, the generated asset hashes, and the security headers from the public response. `curl -sI https://planner.barefootdive.app/ | grep -i content-security-policy` must list both `cloudflareinsights.com` hosts, and a browser load must show no CSP violation for `beacon.min.js`. A successful deployment proves artifact delivery only. It does not establish decompression, gas, reserve, CNS, bailout, cave-procedure, or computer/planner parity.
