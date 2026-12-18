---
"inngest": patch
---

Stop embedding full thread state in `agent/thread.poke` events. Pokes now carry a commit identifier (`pokeId`), and agent runs pull committed thread state on start, waiting briefly for the commit and backing off cleanly via `stateNotReady` if the commit is not yet visible.
