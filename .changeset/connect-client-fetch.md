---
"inngest": patch
---

Connect now sends its `/v0/connect/start` and `/v0/connect/flush` requests with the client's `fetch`, like every other request to Inngest, when `isolateExecution` is `false`. Before, they always used the global `fetch` and ignored the client's `fetch` option. The default worker thread still uses the global `fetch`, because a function can't be passed to a worker thread.
