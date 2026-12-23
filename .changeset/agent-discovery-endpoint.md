---
"inngest": patch
---

Experimental agents find each other through function metadata and one platform call (`GET /v2/functions?metadataType=agent`) instead of `agents/registered` events. The announce cron function and announce-on-sync are removed, along with `Inngest#queryInsights` and `Inngest#listEvents`.
