---
"inngest": patch
---

Support compound duration strings (like `"1h30m"` and `"1h 30m"`) in `timeStr` (`step.sleep`, `step.waitForEvent`, etc.) and throw on unparseable duration strings instead of silently returning `""`.
