---
"inngest": patch
---

Infer event data in function handlers and inbox messages from its JSON representation. For example, a `Date` passed to an event defined with `staticSchema` is typed as a string when the handler receives it. Handlers with input-transforming middleware and inboxes with middleware that wraps steps continue to use the schema's declared event type.
