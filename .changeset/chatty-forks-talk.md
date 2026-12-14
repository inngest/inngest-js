---
"inngest": minor
---

Reading the handler's `inbox` no longer waits. A run handles what is unread and ends; the next message starts a fresh run with the thread's history.

```diff
-const message = await inbox.next({ timeout: "1h" });
+const message = await inbox.next(); // `null` when nothing is unread
```

This is what lets a thread sit idle for days without holding a run open. `drain()` and `nextBatch()` are now `take()`.
