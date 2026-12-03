---
"inngest": minor
---

An agent's `thread` is now a function of the event, fully typed, instead of an expression string.

```diff
 agents.agent({
   triggers: [prOpened],
-  thread: "event.data.pr",
+  thread: (event) => String(event.data.pr),
 });
```

We removed the string form because it couldn't be type-checked against your events. Each agent now serves a small `<id>-route` function that runs it.
