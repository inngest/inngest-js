---
"inngest": patch
---

Call `thread.end()` in a handler to end a thread once the run finishes. Its history is deleted, its sandboxes are destroyed and any threads it started end with it.
