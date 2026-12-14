---
"inngest": minor
---

Typed reports are gone; a started agent hands back its final result.

```diff
-const handle = await agent.start(input, { reports: [{ event: verdict, required: true }] });
+const handle = await agent.start(input);
 const result = await handle.result();
```

We removed `reports` and `thread.report()` because the final result covers the same ground with far less to learn.
