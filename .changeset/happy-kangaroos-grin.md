---
"inngest": patch
---

`thread` can return a tenant alongside the key, so the same key in two tenants is two separate threads.

```ts
thread: (event) => ({ key: String(event.data.pr), tenant: event.data.orgId })
```
