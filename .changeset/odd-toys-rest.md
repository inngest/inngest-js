---
"inngest": patch
---

Agent threads now run on loops. A thread keeps its history, sandboxes and timers itself, and a run only lives as long as it has something to do. This fixes a whole family of dropped, duplicated and out-of-order message bugs.
