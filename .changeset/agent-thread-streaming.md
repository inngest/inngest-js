---
"inngest": minor
---

Stream agent replies as they are written. `openThread()` in `inngest/experimental/agents` sends a message to an agent and returns a token for reading its thread, and `streamThread()` reads it on the server. In the browser, `joinThread()` from `inngest/experimental/agents/ui` and `useThread()` from `inngest/experimental/agents/ui/react` show the thread live, with each reply's text and tool calls as they happen. A dropped connection is made again, and what was missed is read.
