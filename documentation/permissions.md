# Permissions and data boundary

Barefoot Planner works on the device. On the website an account and sync are optional. It requests no application-specific network, location, health, contacts, camera, microphone, or cloud permissions. The browser/native runtime provides only the storage and bundle capabilities needed by the app.

| Resource | Operation | Boundary |
| --- | --- | --- |
| Static PWA/native bundle | Read | Browser or Capacitor WebView |
| Tank Bank | Read/write/archive/delete | IndexedDB, local UI validation |
| Saved plans | Read/write/archive/delete | IndexedDB, immutable cloned snapshots |
| Calculations | Execute | Local pure TypeScript functions |

What the server holds of a diver who signs in, and of one who starts syncing, is in [backend.md](backend.md) and [sync.md](sync.md). There are no application analytics events, subscriptions, or remote calculation calls. The hosted web domain's Cloudflare Web Analytics beacon, injected at the edge, reports page-view and performance timing to Cloudflare only; it reads no application state or storage. Local storage can be cleared by the user or platform and is not a backup.
