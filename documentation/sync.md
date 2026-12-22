# Sync and stored records

Sync copies a diver's cylinders, saved plans, and unit choices between their devices through the account. `SYNC_ENABLED` in `wrangler.jsonc` switches it on and off. The Worker's side is in [backend.md](backend.md#sync-transport); this file covers the device. Sync is not a backup: a deletion reaches every device and the server.

## What syncs

| Kind | Fields that merge on their own | Deleted by |
| --- | --- | --- |
| `settings` | `depth`, `pressure`, `cylinderCapacity` | Never |
| `cylinder` | `name`; `role`; `size` (water volume, working pressure); `gas` (gas with its switch depth, current and minimum pressure, max PPO₂); `archive`; `created` | A tombstone |
| `savedPlan` | `plan`, the whole snapshot, which never changes | A tombstone, which takes its state along |
| `savedPlanState` | `title`, `archive`, `updated` | With its plan |

Values that are only safe together are one field, so a merge never shows a gas with the pressure or limit of another fill. The diver's name, the display theme, the safety acknowledgement, the plan being edited, and Tools inputs never sync.

## How records are kept

`src/storage/database.ts` keeps them in the IndexedDB database `barefoot-planner`:

| Store | Holds |
| --- | --- |
| `rows` | Each record: its fields, each with the stamp of the change that last set it, or the stamp of its deletion |
| `outbox` | Changes that wait to be sent, only once this device syncs |
| `held` | Versions from other devices that this app cannot use yet |
| `meta` | The device's random ID and last stamp, the sync account with its cursor, and marks of what was taken over from `localStorage` |

A change and its place in the outbox are one transaction, and so are a pulled page and its cursor. `localStorage` promises that only within one key, and its roughly 5 MB hold only a few long plans.

`src/storage/library.ts` holds the records in memory, so screens read them at once. A change shows at once and is stored behind it. If it cannot be stored, the app says so and shows what is stored. A `BroadcastChannel` tells the other tabs which records changed.

### The move from `localStorage`

The first start of this version copies `barefoot-dive:tank-bank`, `barefoot-dive:saved-plans`, and `barefoot-dive:preferences` into the database and leaves the keys as they were. They are an old copy from then on, kept for one release. `barefoot-dive:records-moved` says that the move happened.

- A tab that still runs the older version can go on writing the keys. What it changed is taken over at the next start. A record missing there is not deleted here.
- A cylinder or plan that fails validation stays in its key and is reported as before.
- A key that cannot be read as a whole is reported as before, and nothing of that kind can be changed.
- A browser that opens no database goes on with `localStorage`, without sync. Once the records have moved, a database that does not open is an error on screen, and the old copy is not shown as current.
- An older version of the app does not see changes made since the move. Going back to one shows the records as they were at the move.

## How changes merge

- Every change has a hybrid logical clock stamp (`src/storage/hlc.ts`). For each field the later stamp wins, whatever order versions arrive in. `revision`, `createdAt`, and `updatedAt` decide nothing.
- A device's stamps rise past every stamp it has seen, so a clock that is behind does not lose a later change.
- What was saved before the move has a stamp earlier than any change since. A unit choice equal to the default counts as never chosen.
- A deletion is final, also against an edit made later on a device that had not heard of it.
- `revision` counts the changes to a record on this device, those from other devices included. Plan and Tools use it to tell that a cylinder changed.
- Everything pulled is checked before it is used (`fields.ts`, `planShape.ts`). A version from a newer format, dated more than a day ahead, or unreadable is kept aside, counted in the Account dialog, and tried again at each sync.

## The plan on screen

A cylinder that another device or tab changes does not change a Plan or Cave that uses it (`src/app/pinnedTanks.ts`). The plan keeps the values from before and says so, until the diver takes the new ones, edits the cylinder on this device, or stops using it. Unit choices from another device apply when the app next opens.

## When it runs

Nothing is sent before the diver presses "Start syncing this device" in the Account dialog, and signing in alone never starts it. After that a tab syncs when the app opens, five seconds after a change, when the app comes back into view or online, and every five minutes in view (`src/sync/service.ts`). One tab syncs at a time. The native apps never sync.

- **Another account.** A device remembers the account it synced with. Signed in to another, it stops and asks before anything is sent.
- **A lost answer.** The batch is sent again with the same stamps, and the server stores nothing twice.
- **Too large.** A plan over 1,000,000 bytes as sent stays on the device, and the Account dialog names it.
- **Compression.** Plans travel as gzip in base64 and may unpack to at most 8,000,000 bytes. A browser without `CompressionStream` (Safari before 16.4) is not offered sync.
- **A copied browser profile** gives two devices one ID. When the server refuses a stamp for that reason, the device takes a new ID and sends again.

## Tests

`src/storage/fields.test.ts` merges versions in random order with repeats. `src/storage/library.test.ts` covers the move, two tabs, and failures to store. `worker/devices.test.ts` runs two and three devices through the real Worker. `src/sync/service.test.ts` covers when a tab syncs, and `tests/ui/sync.spec.ts` the screens.
