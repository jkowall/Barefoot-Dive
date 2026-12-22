# Permissions and data boundary

Barefoot Planner is single-user and local-only. It requests no application-specific network, account, location, health, contacts, camera, microphone, or cloud permissions. The browser/native runtime provides only the storage and bundle capabilities needed by the app.

| Resource | Operation | Boundary |
| --- | --- | --- |
| Static PWA/native bundle | Read | Browser or Capacitor WebView |
| Tank Bank | Read/write/archive/delete | IndexedDB, local UI validation |
| Saved plans | Read/write/archive/delete | IndexedDB, immutable cloned snapshots |
| Calculations | Execute | Local pure TypeScript functions |

Accounts and sync are switched off: Planner asks its server only whether they are on, and sends it no plan, cylinder, or setting. Someone who has a Barefoot account from Choptima or Blender keeps what that account holds, which Planner's switches do not change. See [backend.md](backend.md) and [sync.md](sync.md). There are no application analytics events, subscriptions, or remote calculation calls. The hosted web domain's Cloudflare Web Analytics beacon, injected at the edge, reports page-view and performance timing to Cloudflare only; it reads no application state or storage. Local storage can be cleared by the user or platform and is not a backup.
