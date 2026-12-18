---
"inngest": patch
---

Trim old agent history when thread state exceeds 2 MiB. The thread keeps pending messages, the latest context and existing summaries. Evicted messages cannot be retrieved.
