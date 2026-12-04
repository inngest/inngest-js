---
"inngest": minor
---

Lending tools and sandboxes to an agent you start is removed.

```diff
-await agent.start(input, { tools: sandboxes.work.tools });
+await agent.start(input);
```

We removed it because it tied the starter's run to the agents it started. They now run independently and outlive it.
