---
"inngest": patch
---

Threads no longer end after a fixed 12 hours. A thread is now cleaned up after 7 days idle by default, counted from the last thing that happened on it and not from when it started. Change it with `limits.idle`.

```ts
agents.agent({ limits: { idle: "30m" } });
```
