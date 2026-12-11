# Objects and FSMs

An object is a function with one state record per key.  Each input for a key is one run.  The run reads the state, runs steps, and writes the state back.  The server runs one input per key at a time.

An fsm is an object that cannot subscribe to events.

## Defining a object

```ts
import { createFSM, createObject } from "inngest/experimental";

type State = {
  phase: "stable" | "canary";
  build: string;
};

const rollout = createFSM(
  inngest,
  {
    id: "connect-app",
    triggers: [
      { event: "compute/deploy.created" },
      { event: "compute/workload.terminated" },
    ],
    key: "event.data.app_id",
    tick: "30s",
    state: { phase: "stable", build: "" } as State,
  },
  async ({ event, input, state, step, object }) => {
    if (event.name === "compute/deploy.created") {
      state.build = event.data.build_id;
      state.phase = "canary";
    }

    const health = await step.run("check", () => checkReplicas(input.key));
    if (health === "starting") {
      return object.wake("recheck", "10s");
    }

    state.phase = "stable";
  },
);
```

`createObject` and `createFSM` return a `ObjectFunction`, a subclass of `InngestFunction`.  Pass it to `serve({ functions: [...] })` with the other functions.

They are pure functions and not methods on the client, like `createDefer`, because the API is experimental.

The options are the options of `inngest.createFunction` with these differences.

- `key` is required.  It is a CEL expression over the event that names the instance.
- `state` is required.  It is the state an instance has before its first commit.  It must be an object or an array.  Its type is the type of `ctx.state`, so cast it when the literal is narrower than the state, as in the example.
- `tick` is optional.  The server runs the instance again that long after a run for the key finishes.
- `idleTTL` is optional.  The server deletes an instance that commits no state for that long.
- `singleton`, `batchEvents`, `debounce`, and a concurrency limit with a `key` are rejected.  The server rejects them too.
- `onFailure` is not supported.

## The handler

| Field    | Content                                                                                 |
| -------- | --------------------------------------------------------------------------------------- |
| `state`  | The state of the instance.  Change it in place.                                         |
| `input`  | `kind` (`event`, `tick`, `wake`, `subscription`, `expired`), `id`, `key`, and `version`.           |
| `event`  | The trigger event, or `inngest/object.tick`, `inngest/object.wake`, or `inngest/object.inbox`. |
| `object`   | `wake`, `end`, and for an object `subscribe`, `inbox`, and `unsubscribe`.                  |
| `step`   | The step tools without `sleep`, `sleepUntil`, `waitForEvent`, and `waitForSignal`.      |

Rules.

- **State is changed, not returned.**  The handler returns nothing.  A returned value is dropped with a warning.  A handler that throws commits nothing.
- **Do not change state in `step.run()`.**  A memoized step does not run its callback again, so the change is lost on the next request of the run.  Assign the step result to the state in the handler body.
- **Block for calls, return for waits.**  `step.run()` and `step.invoke()` are fine.  A run that waits holds the key, so no other input for the key can run.  To wait, call `object.wake()` or `object.subscribe()` and return.  The step tools that wait fail the run with a `NonRetriableError`.
- **Narrow `event` before reading `event.data`.**  A tick and a wake carry only the key and the wake id.  `input.key` is the key for every kind of input.

The `object` calls are collected during the run and sent once, when the handler returns.

- `object.wake(id, after)` runs the instance again after the duration.  The last call in a run wins.
- `object.end()` ends the instance.  The server deletes its state and timers.  A wake from the same run is dropped.  The next trigger event for the key starts a new instance.
- `object.subscribe(id, { event, if, ttl })` and `object.unsubscribe(id)` add and remove a subscription.  The last call for an id wins.  They fail the run in an fsm.
- A subscription outlives the run.  It starts when the run commits and lasts until `object.unsubscribe(id)`, `object.end()`, or its `ttl`.  A subscribe for an id the instance already has replaces the subscription and keeps its unread events.
- `if` is a CEL expression over the incoming event, which it reads as `async`: `"async.data.room == 'a'"`.  There is no trigger event to compare with.

### The inbox

`object.subscribe()` returns the inbox of the subscription.  `object.inbox(id)` returns the same inbox in a later run, without subscribing again.

```ts
async ({ state, input, object }) => {
  if (input.kind === "event") {
    object.subscribe("messages", { event: "chat/message", if: `async.data.room == '${input.key}'` });
    return;
  }

  const messages = await object.inbox("messages").take({ max: 10 });
  if (messages) {
    state.seen += messages.length;
  }
};
```

- The server keeps the events a subscription matched in the inbox, at most 50 events and 4MB.  An event that arrives at a full inbox is dropped.  Events nobody took stay for the next run.
- Every event that goes into the inbox starts one run with `input.kind` set to `"subscription"` and `input.id` set to the subscription id.  The run's `event` is `inngest/object.inbox`, which has the key, the subscription id, and the id of the matched event, and not the event itself.  The run reads the inbox to get it.
- `inbox.take({ max })` takes up to `max` events from the head, or all of them.  It returns `null` when the inbox is empty, never an empty array.  `inbox.next()` is `take({ max: 1 })` and returns one event or `null`.
- A read never waits.  It takes what the inbox holds now.  One run can take the events of several matches, and the runs those matches started then read `null`.
- A read is one step.  The events move from the inbox into the run, so a replay of the run gets the same events and no other run gets them.
- A read inside `step.run()` fails the step.
- A `object` call inside `step.run()` fails the step, for the same reason as a state change there.

## Wire protocol

Sync.  The function config has an `object` block, and the SDK sends `capabilities.object = "v1"`.  The server rejects an `object` block from an SDK without the capability.

```json
{ "object": { "kind": "fsm", "key": "event.data.app_id", "tick": "30s", "idle_ttl": "1w" } }
```

Request.  A `object` block next to `event` and `steps`.  The server sends it on every request of the run.  `state` is null until the first commit, and the SDK then uses a copy of the initial state.  An object request without the block fails the run without retry.

```json
{ "object": { "state": null, "version": 0, "key": "app_123", "input": { "kind": "event", "id": "" } } }
```

Response.  A run ends with one `ObjectReturn` opcode in a 206.  `version` is the request's version, sent back unchanged.  The server commits the state only when the stored version did not move.

```json
[{ "op": "ObjectReturn", "id": "<hash>", "name": "object", "data": {
    "state": { "phase": "stable", "build": "b1" },
    "version": 0,
    "end": false,
    "wake": { "id": "recheck", "after": "10s" }
} }]
```

Inbox read.  A read is not a step.  The request's `object.inboxes` maps each inbox id to `{ "count": n }`, the unread events the inbox gives this run, fixed at the run's first request.  An inbox with no count reads empty without a network call.  The first read of an inbox in a request calls `GET /v2/execution/runs/{runId}/object/inboxes/{inboxId}` with the usual API auth, and the SDK keeps the answer for the rest of the request and hands the events out in order.

```json
{ "data": [{ "id": "01J...", "event": { "name": "msg", "data": {} } }] }
```

The ids of the events the handler took go back in the `ObjectReturn` as `read`, by inbox id.  The server removes them when the state commits.

```json
"read": { "messages": ["01J..."] }
```

Subscription run.  The run's event is `inngest/object.inbox`, and the `object` block has `input.kind` `"subscription"` with the subscription id.

```json
{ "name": "inngest/object.inbox", "data": { "key": "app_123", "id": "messages", "event_id": "01J...", "opened_by": "01J..." } }
```

## In the engine

`ObjectRun` in `object.ts` holds the state and the collected `object` calls of one request.  The engine creates one when the function is a `ObjectFunction` and the request runs its main handler.

- `createFnArg` adds `state`, `input`, and `object` to the context.
- The step handler rejects the opcodes in `objectRejectedOps`.
- The `ObjectRun` gets the run id and an inbox fetcher that calls `InngestApi.getObjectInbox`.
- The `function-resolved` handler returns `steps-found` with one `ObjectReturn` in place of a plain 200.  The server fails an object run that ends without one.
- The server does not accept a `ObjectReturn` in a checkpoint.  With checkpointing, the steps that are not checkpointed yet go in the same response, before the `ObjectReturn`.  The server saves them and then commits the state.
- Every other response is the same as for a normal function.  A step result, a planned step, or an error has no `ObjectReturn`, and the server calls the SDK again or retries.
- A tick, a wake, and a subscribed event are not checked against the trigger schemas.

## Limits

- Subscriptions need a server with the inbox API.  A `ttl` is at least a minute, and a run with a shorter or too long one fails without retry.  Subscribing again with the same event and `if` keeps the first expiry.
- When a subscription's `ttl` passes, the server removes it and starts a run with `input.kind` `"expired"` and `input.id` the subscription id.
- A queued subscription run is not cancelled when an earlier run already took its event.  It runs, reads `null`, and ends.
- The inbox types (`ObjectInbox`, `ObjectInboxMessage`) are not exported from `inngest/experimental` yet.
- `defer()` is skipped with a logged error.  The server accepts only step outputs next to a `ObjectReturn`.
- Middleware does not see the state on its way out.  `wrapFunctionHandler` gets `undefined` as the output, so the encryption middleware does not encrypt the state.
- The server caps the state at 512KB.  A larger state fails the run without retry.

## Tests

- Unit tests are in `src/components/ObjectFunction.test.ts`.
- Integration tests are in `src/test/integration/object/`.  They are skipped unless `INNGEST_TEST_OBJECTS` is set, because they need a Dev Server that runs objects.  Start that Dev Server on port 8288 first.  The test harness uses a Dev Server that already listens there.
