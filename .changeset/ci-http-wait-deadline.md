---
"@inngest/ci": patch
---

Bound each `waitForHttp` request by the remaining polling deadline so a slow health check cannot report success after timing out.
