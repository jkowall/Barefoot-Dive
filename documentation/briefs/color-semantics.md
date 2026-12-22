# Brief: A completion cue that shows safety errors

- **Source:** views and motion plan (audit of 0.5.2 on 2026-09-26, rechecked against 0.8.0 on 2026-09-30; decisions confirmed by Jonah on 2026-09-30). Proposal B1.
- **Status:** ready to implement. No engine, calculation, storage, or schema change.
- **Already done:** the color part of this brief (V1). Jonah's later decision of 2026-12-22 replaced its rule: nothing the app calculates is green, including sufficient gas. See `design.md`.

Read `AGENTS.md` first. It is binding, including the verification matrix, the visual baseline rules, and the git policy.

## Current behavior

- `PlanPage` announces "Plan calculation complete" after every successful calculation, including a plan whose `safetyStatus` is `"unsafe"`. The default draft at 45 minutes is one: its back-gas cylinder crosses its reserve at 42:53 (`RESERVE_CROSSED`).
- `CavePage` announces "Cave calculation contains safety errors" with the same accent border draw as a success.
- `CompletionNotice` in `src/ui/index.tsx` has no tone.

## Requirements

Give `CompletionNotice` an optional `tone` (`"default"` or `"danger"`), exposed as `data-tone`. Danger draws the border in `--bf-danger` instead of `--bf-accent`; the copy keeps text colors.

- A Plan calculation whose `safetyStatus` is `"unsafe"` announces "Plan calculated with safety errors", with "Review the diagnostics before saving or using this plan.", in the danger tone.
- Cave's existing "Cave calculation contains safety errors" uses the danger tone.
- Saves, Tank Bank, and Tool notices are unchanged. Reduced motion still shows the finished border at once.
- Use existing tokens only. Add no colors, gradients, or motion.

## Owned paths

- `src/app/PlanPage.tsx` and `src/app/CavePage.tsx` (the completion calls only)
- `src/ui/index.tsx` (`CompletionNotice` only), `src/styles/results.css` (the completion danger variant)
- `tests/ui/color-semantics.spec.ts`, `documentation/flows.md`, `documentation/tests.md`, `CHANGELOG.md`

## Tests

- The default draft at 45 minutes announces "Plan calculated with safety errors" in the danger tone.
- The unsafe nested-scenario Cave case announces "Cave calculation contains safety errors" in the danger tone.
- Keep the existing "Plan calculation complete" and "Cave calculation complete" assertions; they cover plans without errors.

## Verification

```bash
npm run check
npm run test:ui
npm run test:visual
git diff --check
```

## Git and pull request

- Sign every commit (`git commit -S`), open one pull request against `main`, and delete this brief in that pull request.
- Merging stays with Jonah; do not merge the pull request yourself.
