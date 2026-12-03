---
"inngest": minor
---

`anthropic()` now takes your own Anthropic client, so retries, timeouts and base URL are exactly what you configured.

```diff
-anthropic({ model: "claude-sonnet-5-5" })
+anthropic({ client: new Anthropic(), model: "claude-sonnet-5-5" })
```

We removed `apiKey` and `baseURL` because they duplicated the client's own options. Model options are now typed from your installed SDK version.
