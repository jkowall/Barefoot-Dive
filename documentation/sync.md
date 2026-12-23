# Sync and stored records

Sync copies a diver's cylinders, saved plans, and unit choices between their devices through the account. `SYNC_ENABLED` in `wrangler.jsonc` switches it on and off. The Worker's side is in [backend.md](backend.md#sync-transport); this file covers the device. Sync is not a backup: a deletion reaches every device and the server.

## What syncs

| Kind | Fields that merge on their own | Deleted by |
| --- | --- | --- |
| `settings` | `depth`, `pressure`, `cylinderCapacity` | Never |
| `cylinder` | `name`; `role`; `fill` (water volume, working pressure, gas with its switch depth, current and minimum pressure, max PPO₂); `archive`; `created` | A tombstone |
| `savedPlan` | `plan`, the whole snapshot, which never changes | A tombstone, which takes its state along |
| `savedPlanState` | `title`, `archive`, `updated` | With its plan |

Values that are only safe together are one field, so a merge never shows a gas, or an amount of it, that no device showed. Of two edits to one fill made apart, the later one wins whole. The diver's name, the display theme, the safety acknowledgement, the plan being edited, and Tools inputs never sync.

## How records are kept

`src/storage/database.ts` keeps them in the IndexedDB database `barefoot-planner-records`:

| Store | Holds |
| --- | --- |
| `rows` | Each record: its fields, each with the stamp of the change that last set it, or the stamp of its deletion |
| `outbox` | Changes that wait to be sent, only once this device syncs |
| `bodies` | The packed plans among them, apart because the outbox is read often |
| `staged` | What came of an answer whose last page is not here yet, merged to one entry for each record |
| `held` | Versions from other devices that this app cannot use yet |
| `meta` | The device's random ID and last stamp, the sync account with its cursor, marks of what was taken over from `localStorage`, which signing-in this is, the database's own random name, and a token that every change to a row renews |

A change and its place in the outbox are one transaction, and so are the last page of an answer, everything put aside before it, and the cursor. `localStorage` promises that only within one key, and its roughly 5 MB hold only a few long plans.

`src/storage/library.ts` holds the records in memory, so screens read them at once. Screens and calculations get only what is stored: a change shows once it is, and if it cannot be stored, the app says so. No plan is calculated from a pressure that was not saved. The answer to a change holds its record as it was stored, from the same transaction. When the browser stops answering, or another tab updated the app, a cylinder may have changed without this tab knowing it. Then no cylinder is offered or used in a plan, and no change is taken, until the page is reloaded.

A `BroadcastChannel` tells the other tabs which records changed, and that syncing changed. A tab that was asleep compares the token when it comes back into view and at the end of each sync, and reads again what it missed.

A new size, gas, or pressure is stored only over the one it was made to. When another device or tab stored a different one meanwhile, nothing is saved. With Tank Bank's editor open, it lists every value that differs, and the diver chooses which to go on with. While a cylinder is being stored, nothing else on that page can be pressed or typed.

### The move from `localStorage`

The first start of this version copies `barefoot-dive:tank-bank`, `barefoot-dive:saved-plans`, and `barefoot-dive:preferences` into the database and leaves the keys as they were. They are an old copy from then on, kept for one release. `barefoot-dive:records-moved` holds `moving`, and `moved` once it is done, with the database's name and the time. It is written before the records move: without room for it, the app stays with `localStorage`. One tab moves them at a time.

- A tab that still runs the older version can go on writing the keys. What it changed is taken over as soon as it is written, or when this tab comes back into view or starts, before a new plan can use the value from before. A plan on screen keeps the values it was made with, and says so. It is not taken over where the same value was also changed here: then the one here stays, and every tab names the cylinder until the diver says that they have checked it. A record missing there is not deleted here.
- A cylinder or plan that fails validation stays in its key and is reported as before.
- A key that cannot be read as a whole is reported as before, and nothing of that kind can be changed, while the database has no record of that kind. Once it has some, a key damaged later is ignored.
- A browser that opens no database goes on with `localStorage`, without sync. If there are records, the app says where they come from and to check them, since the mark itself can be lost. It also says when there is no room to write the mark for a database that is in use. Once the records have moved, a database that does not open is an error on screen, and the old copy is not shown as current.
- When the browser has lost the database, holds another one than the mark names, or cannot open one while the mark says `moving`, the app says so, with the time of the old copy, and opens that copy only when the diver asks. Putting them away and copying the old records is one transaction. If the database turns out to be the right one after all, it opens, and the app says so. Whatever records another database held are then put away in its `meta` store, and nothing reads them. If the old copy is in place and the screens could not show it, the next start says that it is in use. A database of a build from before the release counts as lost: it has another name and is left alone.
- A tab that went on with `localStorage` shows and changes nothing there once another tab has moved the records.
- Unit choices are taken over only where they are there and can be read.
- An older version of the app does not see changes made since the move. Going back to one shows the records as they were at the move.

## How changes merge

- Every change has a hybrid logical clock stamp (`src/storage/hlc.ts`). For each field the later stamp wins, whatever order versions arrive in. `revision`, `createdAt`, and `updatedAt` decide nothing.
- A device's stamps rise past every stamp it has seen, so a clock that is behind does not lose a change to something it has seen. A change made on it before it saw a later-stamped one can lose.
- What was saved before the move has a stamp earlier than any change since. A unit choice equal to the default counts as never chosen.
- A deletion is final, also against an edit made later on a device that had not heard of it, and whatever its date.
- `revision` counts the changes to a record on this device, those from other devices included. Plan and Tools use it to tell that a cylinder changed.
- Everything pulled is checked before it is used (`fields.ts`, `planShape.ts`). A version from a newer format, dated more than a day ahead, or unreadable is kept aside, counted in the Account dialog, and tried again once the app is newer or the date is reached. While a kept version of a cylinder is later than the size, gas, and pressures here, no screen offers that cylinder, and a plan that uses it has to be given another. It goes along, still unshown, when the device moves to another account, and is sent there once it can be used. If an answer was cut off before that move, the rest of it never comes, and it could have been about any cylinder. So no cylinder here is shown or sent until the diver has said in the Account dialog what is in it: a choice where something else had come, and otherwise a look at the values. One that is wrong shows in Tank Bank alone, to be corrected, and no plan or tool offers it. A plan or tool can hold a copy of a cylinder's values: a gas-only plan, a plan whose gas was taken off its cylinder, and any tool that took one. The app compares each copy with Tank Bank whenever it draws the screen. If they differ, if the cylinder is in doubt or gone, or if Tank Bank cannot be read, nothing is calculated from the copy or saved until the diver takes the new values or answers for the copy. It is sent only once the diver says that it is right, not with the correction: a change of its role is stored with its gas too. What arrives of it meanwhile is only put beside it, the latest by its stamp. The question before the move says that not everything had come.
- A cylinder has to pass what Tank Bank's editor asks (`cylinderRules.ts`). A plan has to be whole and agree with itself: a schedule from the surface and back without a gap, with the stops and times its summary names, on gases and from cylinders of its own dive, with every gas breathed in the ledger. A cave plan has a route, and its way out is that route turned round. On a rebreather, the gas it names is what a loop that fails at the end of the way in needs, and the time to surface after a failure counts from the end of the way out.
- A saved plan shows once both its records are here, and a cylinder once all its parts are. The Account dialog counts those that lack one.

## The plan on screen

A cylinder that another device or tab changes does not change a Plan or Cave that uses it (`src/app/pinnedTanks.ts`). The plan keeps the values from before and says so, until the diver takes the new ones, edits the cylinder on this device (which counts at once, also when another tab changed its name meanwhile), stops using it, or chooses it for another gas. A gas always chooses from the cylinders as they are now. Unit choices from another device apply when the app next opens.

## When it runs

Nothing is sent before the diver signs in. The Account dialog says beside the sign-in buttons what is copied, and that a deletion reaches every device. It then starts sync as it reads the account, on the way back from the provider. That holds for the sign-in begun beside those words, once the provider sends the diver back signed in. One they turned back from, or whose account could not be read at once, starts nothing, whoever signs in next. Anybody else who is signed in reads them first, with a button that starts it. A sign-out or deletion that failed starts nothing, drops what was planned, and sends nothing until the next change, return to the app, or regular sync. A device that synced with another account asks first. After that a tab syncs when the app opens, one second after a change, when the app comes back into view or online, and every 60 seconds in view (`src/sync/service.ts`). All Barefoot apps use these times. A regular sync that finds nothing new is one request. One tab syncs at a time. The native apps never sync.

- **Another account.** A device remembers the account it synced with. Signed in to another, it stops and asks before anything is sent. What was not sent before that, what is changed meanwhile, and later changes to the same records wait: back in the first account, once the server has said that this one is signed in, the Account dialog asks whether they belong to it, and takes the answer only for those it showed. Values set again in the first account are sent as usual, without the ones that wait, unless the record itself began under the other account. It names each, and says what gas and pressures wait with a cylinder, since the other devices show earlier ones until then. It asks about deletions on their own and by name, and the answer counts only for those it listed. Those the diver does not want come back from the server. A record made and deleted while nothing could be sent is not asked about, since no server has it. When the diver adds the device's records to the other account, deletions made before are not sent there.
- **The first sync.** Every tab hears of it before anything is sent. A deletion confirmed on a screen that did not yet say that it reaches other devices is refused.
- **Signing out.** A sync under way ends in every tab, and an answer that still comes is not used. The database keeps count of it, so a sign-out and the storing of an answer cannot cross. A sync that is signed out of at its very end is not noted as finished.
- **A long answer.** The server sends every version there was, oldest first. Until the last page is here, everything is put aside, so that no screen shows a pressure that has long been used, or a plan without its title. Then all of it becomes the records in one transaction. A version that was held and can be used now waits for the end of the next sync too.
- **A clock that is ahead.** The server refuses changes dated more than ten minutes after its own time, since they would win over every later one. The device notes the refusal, so such a change does not go out later by itself, once enough time has passed. The app asks the diver to set the clock, then takes everything the server has, gives those changes a new stamp, in the order they were made, and sends them. Nobody can tell when they were really made. Where another device changed the same cylinder's size, gas, or pressures since, that device's values are used, and the Account dialog shows both and asks. A device that has not sent its own change by then is not known yet. So the corrected values go out with `after`, the stamp of the last ones this device knew of. Whichever device sees them next to others from between that stamp and theirs asks as well, and uses the corrected ones meanwhile. Either answer, also that the values in use are right, is a change of its own, and every question about earlier values ends with it on all devices. The choice counts as a change made here, so a plan that uses the cylinder goes on with it.
- **A lost answer.** The batch is sent again with the same stamps, and the server stores nothing twice. Of each cylinder one change waits, with all that is new. Each value that comes back from the server, or that a later one there has replaced, is taken out of it, so no old value is sent again. A pressure of this device that comes back is never taken for another device's.
- **A full account.** The server takes no plan that would pass the account's limit ([Backend](backend.md)). Its refusal says how much still fits. After each refusal the device first takes everything the server has, so that no pressure it holds is sent in place of a later one. It then sends its deletions alone, since they make room and always go in, and tries everything again. If that is refused too, it sends what the server says takes no room, as after an answer that was lost, and then what fits: gas and pressures, then archiving, since an old pressure on another device can look right. The server keeps the last 1,000,000 bytes for those alone, so no name, role, or setting can take their room, whichever goes first. Then the other changes, and plans last. It goes on taking what others send. What does not fit waits here, and the Account dialog says whether cylinders are among it.
- **Too large.** A plan over 1,000,000 bytes as sent, or 8,000,000 unpacked, stays on the device, and the Account dialog names it.
- **Compression.** Plans travel as gzip in base64 and may unpack to at most 8,000,000 bytes. A browser without `CompressionStream` (Safari before 16.4) is not offered sync.
- **A copied browser profile** gives two devices one ID. When the server refuses a stamp for that reason, the device takes a new ID and sends again. The ID therefore does not tell whose pressure a version holds: each cylinder notes the last 20 fills this device gave out, and the latest one the server is known to have. After a clock correction only that latest one is compared, so one that was replaced since cannot come back. If this device gave it out, nobody is asked.

## Tests

`src/storage/fields.test.ts` merges versions in random order with repeats. `src/storage/library.test.ts` covers the move, two tabs, and failures to store. `worker/devices.test.ts` runs two and three devices through the real Worker. `worker/sequences.test.ts` plays random sequences of edits, lost answers, wrong clocks, answers, and changes of account on two devices; `SEQUENCES=1-8000` runs that many. `src/sync/service.test.ts` covers when a tab syncs, and `tests/ui/sync.spec.ts` the screens.
