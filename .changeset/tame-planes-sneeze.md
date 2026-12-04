---
"inngest": minor
---

Inbox reads are simpler: `take()` replaces both `nextBatch()` and `drain()`.

```diff
-const batch = await inbox.nextBatch({ max: 10 });
-const rest = await inbox.drain();
+const batch = await inbox.take({ max: 10 });
+const rest = await inbox.take({ timeout: 0 }); // `null` when empty
```

We removed `drain()` because `timeout: 0` says the same thing.
