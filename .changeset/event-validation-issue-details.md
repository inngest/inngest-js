---
"inngest": patch
---

Event schema validation errors now include the per-field issue details from nested union failures (e.g. `ingredientIds[0]: Invalid input: expected string, received number`) instead of only the top-level `value: Invalid input`. The full issues array is also attached to the error as `issues` and `cause`.
