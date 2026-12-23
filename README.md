# Barefoot Planner

Barefoot Planner is an offline-first, client-only technical dive-planning PWA with Capacitor iOS and Android shells. It supports open-circuit (OC) and CCR planning with low and high setpoints, gas and reserve accounting (with or without cylinders), Tank Bank equipment records, saved local snapshots, and an experimental cave route/scenario workflow.

## Implemented scope

- Pure, deterministic, unit-branded TypeScript calculations using metres, seconds, bar absolute, litres, and fractions.
- A 16-compartment ZH-L16C engine with gradient factors, tissue ceilings, event segments, OC gas switches, CCR low and high setpoints with separate switch-up and switch-down depths, travel/deco gases, diluent, dil-out, and bailout. New CCR plans use ambient-limited high-setpoint ascent after the high setpoint is active; stored plans without that field keep leave-to-low ascent. Plan and Cave Setup expose a 3 m or 10 ft stop grid; on the 10 ft grid oxygen at the 20 ft stop follows the named `oxygen-at-20ft-stop-v1` policy when the ceiling allows.
- CCR bailout generated from the exact trigger state at the selected at-depth time, rather than from a separately reconstructed profile. Open-water CCR Setup can opt into Static, Bottom/deco, or Timed bailout SAC/RMV modes and optional problem-solving time at the trigger; Cave rejects those fields until turn limits are reviewed with them.
- Integrated gas use and reserves, including fixed, custom, thirds, sixths, and rock-bottom policies, with reserve-crossing diagnostics. New open-water OC plans charge the bottom RMV until the first stop and the deco RMV from there; a Setup switch restores the original rule, the deco RMV from the end of bottom time. Open-water plans can instead enter gases only and read the minimum volume to carry per gas.
- Eleven production calculator tools: MOD, Best Mix, END, gas density, PPO2, SAC/RMV, gas duration, rock bottom, cylinder gas, CNS, and simplified bailout. The UI calls these production functions; there is no parallel demo calculator path.
- The task-oriented Tools library organizes those eleven capabilities into focused, responsive workspaces. Emergency Gas contains Rock Bottom / Minimum Gas and Simplified Bailout modes; it checks an entered schedule, optionally against one OC cylinder and always against one CCR bailout cylinder. It does not generate a decompression or bailout plan. See [`documentation/tools.md`](documentation/tools.md).
- Tank Bank records with explicit cylinder/gas assignment, analyzer-first fields, revision metadata, archive/restore, and local persistence. Depth, pressure, and cylinder-capacity preferences are independent: imperial cylinders use rated surface ft³ at working pressure, while metric cylinders use physical water-volume litres.
- Saved plans as immutable input/equipment/result snapshots. Recalculation creates a new revision with lineage, engine/convention metadata, warnings, and (for cave plans) complete cave input/result context.
- Plan and Cave use distinct Setup and Review views. The first calculation requires an explicit action; later valid edits recalculate after a short pause while the app suppresses superseded results and saving. Current drafts and matching results remain available across primary-workspace navigation for the app session.
- Primary, CCR bailout, Cave base/scenario, and stored base-plan results use time-accurate runtime/depth profiles with emitted phase bands, switch and reserve markers, endpoint ceiling checkpoints, and mouse, touch, and keyboard scrubbing. The readout interpolates planned depth within a segment and shows the CCR loop PPO₂ at that depth. Continuous physiological and cylinder state remain outside the graph contract.

Cave planning is deliberately experimental. It models route legs, penetration/exit exposure events, accessible cylinders, per-cylinder turn-pressure/reserve limits, and scenarios for lost back gas, lost buddy, scooter failure, stage failure, and CCR loop failure. Review aggregates the base-plan and every enabled scenario's diagnostics so an unsafe unselected scenario remains visible before saving. Gas-derived maximum distance/time is reported only when a bounded search can establish safe and unsafe candidates after recalculating tissues, decompression, and the relevant OC or CCR-bailout ledgers. A cave ceiling-safe route must be explicitly modeled and checked; cave results are not a claim of qualified cave-diver procedure or planner parity and remain pending qualified cave-diver review.

Compatibility presets named for MultiDeco and Shearwater are selectable scheduling presets only. They are explicitly experimental and make no firmware, schedule, or parity claim.

## Development and verification

```sh
npm install
npm run lint
npm run test
npm run build
npm run check
```

Focused suites are available with `npm run verify:deco`, `npm run verify:gas`, `npm run verify:exposure`, and `npm run verify:cave`. Browser smoke and visual checks use `npm run test:ui` and `npm run test:visual` and require the Playwright browser environment. Each run builds the app and serves it on a free port, preferring one derived from the checkout's path and moving to the next port when another server answers there or another run has reserved it, so parallel worktrees never share a preview server. `PLAYWRIGHT_PORT` pins a port from 1024 to 65535; `PLAYWRIGHT_REUSE_SERVER=1` tests a preview already running on the preferred port and skips the build. `npm run build:mobile` runs the web build and Capacitor sync; opening native projects is a separate gate. Cloudflare deployment is documented in [`documentation/deployment.md`](documentation/deployment.md). No signed or store-submitted native artifact is present in this repository.

## Data, safety, and trust boundaries

The app runs calculations locally in the browser or native WebView and stores Tank Bank and saved-plan data in the browser (IndexedDB). On the website, signing in with Google or Apple is optional, and a signed-in diver can sync cylinders, saved plans, and unit settings between devices (`documentation/backend.md`, `documentation/sync.md`). It has no network calculation service, bundled analytics, subscriptions, provider credentials, or bundled secrets. The hosted web domain uses Cloudflare Web Analytics, which Cloudflare injects at the edge to count page views; it receives no plan, Tank Bank, or calculation data, and the native shells do not load it. Clearing browser/app storage removes local data; neither snapshots nor sync are a backup.

Outputs are decision support. Analyze gases with appropriate equipment, verify assumptions and final readings, and have a qualified diver review the plan. Public web availability does not establish decompression, CNS, bailout, reserve, or cave-procedure safety or parity with a computer/planner. See [`documentation/reference-validation.md`](documentation/reference-validation.md) for the current evidence boundary.

See [`ROADMAP.md`](ROADMAP.md) for sequenced validation and product work. See [`design.md`](design.md) and [`documentation/`](documentation/) for product and implementation detail.

## License

Copyright 2026 Jonah Kowall. Licensed under the [Apache License 2.0](LICENSE).
