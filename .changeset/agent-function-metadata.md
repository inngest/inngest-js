---
"inngest": minor
---

Functions accept a `metadata` option, a free-form object that is sent to Inngest when the app syncs. Experimental agents and their threads use it to publish their configuration (`type: "agent"` and `type: "thread"`). Thread runs started through an agent route are now tagged with the same session keys as direct ones.
