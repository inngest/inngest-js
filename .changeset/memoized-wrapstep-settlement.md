---
"inngest": patch
---

Fix memoized step settlement when `wrapStep` middleware rejects on memoized data or recovers from a memoized error, preventing hung runs and unhandled promise rejections.
