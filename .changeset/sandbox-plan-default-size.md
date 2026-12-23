---
"inngest": patch
---

A sandbox created without a size no longer asks for 2 vCPUs and 2048 MiB. It now gets the largest default its plan allows: 2 vCPUs and 2048 MiB on paid plans, 1 vCPU and 1024 MiB on free accounts. In `inngest.sandboxes.create()` and `step.sandbox.create()`, `vcpu` and `memoryMb` are now optional: set both or neither. `group.sandbox("id", ...)` with an ID alone sends no size. `group.sandbox({ id, ... }, ...)` with options follows the same both-or-neither rule as `create()`, as it required both before. One-shot runners such as `step.sandbox.python()` and agent sandbox definitions send no size when given none, and when given only one of the two they still fill the other from 2 vCPUs / 2048 MiB.

Do not merge this until the matching API change (inngest/monorepo#10251) is deployed. Changesets publish from `main`, and the API before that change answers a create without a size with HTTP 400 "vcpu must be a positive uint32 value".
