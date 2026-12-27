---
"inngest": patch
---

Fix finished runs being retried and failing when a function returns a `BigInt` or a circular object. `BigInt`s are now dropped and circular references replaced, the same as for step output. Durable Endpoints get the same fix, and a step that returns a bare `BigInt` no longer runs twice.
