---
"inngest": minor
---

Add experimental `createObject` and `createFSM` to `inngest/experimental`.  An object is a function with one state record per key.  Each input for a key is one run, and the handler changes `state` in place.  A run can ask for a later run with `object.wake()`, end the instance with `object.end()`, and an object can subscribe to events with `object.subscribe()`.  The SDK now sends the `object` capability at sync.
