---
"inngest": minor
---

`kv.thread` is removed from the agent handler. A thread now keeps its own state between runs, so there is nothing to store by hand.
