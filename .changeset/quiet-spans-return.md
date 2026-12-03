---
"inngest": patch
---

Fix missing auto-instrumentation spans in `extendedTracesMiddleware()` and OpenTelemetry peer conflicts on fresh installs. Keep `@opentelemetry/auto-instrumentations-node` below `0.82.0` and `@opentelemetry/api` below `1.10.0` so both resolve to versions compatible with OpenTelemetry SDK 2.x.
