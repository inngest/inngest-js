---
"inngest": minor
---

`inbox` can be a function of the thread, so the events a thread listens for can depend on what started it.

```ts
inbox: ({ event }) => [{ event: ciPassed, if: `async.data.pr == ${event.data.pr}` }]
```

A source event never opens a thread; it only reaches threads that exist.
