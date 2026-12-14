---
"inngest": patch
---

An agent can now stop and ask for what it needs with `request_input`.

```ts
try {
  await handle.result();
} catch (err) {
  if (err instanceof AgentNeedsInputError) {
    await handle.message(await askUser(err.question));
  }
}
```

The run ends cleanly as `needs_input`, and your reply starts the next one.
