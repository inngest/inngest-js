# Realtime V2: declarative channels with the core SDK

This example demonstrates the new realtime API built into the core `inngest` package.

## What it shows

- **Declarative channels** with `realtime.channel()` and typed topics
- **Non-durable publish** via `inngest.realtime.publish(topicRef, data)`
- **Durable publish** via `step.realtime.publish(id, topicRef, data)`
- **Server-side subscribe** via `inngest.realtime.subscribe()`
- **Shared channel definitions** imported by both publisher and subscriber

## Setup

```bash
npm install
```

To test against local inngest package changes (before publishing):

```bash
# From packages/inngest/
pnpm build && pnpm local:pack

# From this directory
npm install --no-save ../../../packages/inngest/inngest.tgz
```

## Run

```bash
npm run dev
```

This starts the Inngest Dev Server and the example app. The app uses dev mode, so it connects to the local server without Inngest Cloud keys. After syncing, it subscribes to updates for the first upload before sending five upload events.
