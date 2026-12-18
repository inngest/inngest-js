---
"inngest": patch
---

Retry a missing final thread append once. If the retry also completes without advancing the read cursor and its final append never arrives, report the failure to waiting callers and allow later messages to run.
