---
"inngest": patch
---

Fix `sendSignal` dropping `env` and forwarded headers when calling the signals API, and read the cloned response body when handling non-conforming JSON error responses.
