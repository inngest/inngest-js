<p align="center">
  <a href="https://www.inngest.com">
    <img src="https://raw.githubusercontent.com/inngest/inngest-js/main/packages/inngest/readme-banner.jpg" alt="Inngest: Keep all your weird workflows running" />
  </a>
</p>

# Inngest TypeScript SDK

**Inngest is the durable runtime for asynchronous workflows and AI agents. Build reliable backends with steps that retry, pause for events, defer work, and handle traffic spikes. Run functions on existing infrastructure or deploy them with Inngest Compute, with step-level traces built in.**

```bash
npm install inngest
```

```ts
import { Inngest } from "inngest";
```

This package is the official TypeScript SDK (`inngest` v4). Define functions in your app, serve them over HTTP or Connect, and let Inngest run, retry, and trace each step.

- [Documentation](https://www.inngest.com/docs)
- [TypeScript quick start](https://www.inngest.com/docs/durable-execution/quick-start/typescript-quick-start)
- [TypeScript SDK reference](https://www.inngest.com/docs/reference/typescript/intro)

## Dev Server and Cloud

Your Inngest functions need an orchestrator. The SDK runs the function code in your app, and the orchestrator receives events, schedules each run, stores step state, retries failed work, resumes waits, and records traces.

Use the [Dev Server](https://www.inngest.com/docs/local-development) for local development. SDK v4 sends events to Inngest Cloud unless you set `INNGEST_DEV=1`.

In production, connect the same app to [Inngest Cloud](https://app.inngest.com/sign-up) or a [self-hosted Inngest server](https://www.inngest.com/docs/self-hosting). Cloud keeps the orchestrator running after deploys, stores run state outside your app, and invokes your functions on your own infrastructure. Your app still runs the function code. Inngest Cloud is [free to start](https://www.inngest.com/pricing), and no credit card is required.

## Features

- **Durable steps:** Put retriable work in `step.run()`. Inngest saves each result, retries only the failed step, and resumes after a crash or deploy.
- **Waits and schedules:** Pause a run with `step.sleep()` or `step.waitForEvent()` without holding a worker. Start work from events, webhooks, or cron.
- **Fan-out and fan-in:** One event can start several independent function runs, each with its own retries. Collect results with `Promise.all()` or [`step.invoke()`](https://www.inngest.com/docs/durable-execution/guides-and-advanced/patterns/fan-out).
- **Flow control:** Limit concurrency, throttle or rate-limit starts, debounce bursts, batch events, keep a singleton, and raise priority, including [per-tenant keys](https://www.inngest.com/docs/durable-execution/flow-control/multi-tenancy).
- **Agents and workflows:** Share steps, retries, waits, flow control, and traces across both. Wrap model and tool calls in steps, using any model SDK.
- **Any host or Compute:** Run functions on serverless platforms, containers, or long-running servers. Select accounts can deploy functions with [Inngest Compute](https://www.inngest.com/docs/durable-execution/deploying-functions/inngest-compute).
- **Traces and Realtime:** Inspect each step, wait, retry, and error in a run trace. Stream progress to users, and group related runs with [`meta.sessions`](https://www.inngest.com/docs/agent-evals/sessions).
- **Evals on the same runs:** Score outcomes, compare live variants with `group.experiment()`, and attach later feedback with deferred scoring. Scoring is beta.
- **Managed coordination:** Inngest Cloud coordinates runs and stores step state. Your app still runs the function code, or you can [self-host Inngest](https://www.inngest.com/docs/self-hosting).

## Quick start

The example below uses the Next.js App Router. Other frameworks use the same client, function, and `serve({ client, functions })` pattern with a different adapter. See [serving Inngest functions](https://www.inngest.com/docs/learn/serving-inngest-functions) and [Serve functions](https://www.inngest.com/docs/durable-execution/deploying-functions/serve).

Create a shared client:

```ts
// src/inngest/client.ts
import { Inngest } from "inngest";

export const inngest = new Inngest({ id: "my-app" });
```

Define a function with the current trigger syntax and durable `step.run()` work:

```ts
// src/inngest/functions.ts
import { inngest } from "./client";

export const processTask = inngest.createFunction(
  { id: "process-task", triggers: { event: "app/task.created" } },
  async ({ event, step }) => {
    const result = await step.run("handle-task", async () => {
      return { processed: true, id: event.data.id };
    });

    return { message: `Task ${event.data.id} complete`, result };
  },
);
```

Register the function and export the App Router methods:

```ts
// src/app/api/inngest/route.ts
import { serve } from "inngest/next";
import { inngest } from "../../../inngest/client";
import { processTask } from "../../../inngest/functions";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [processTask],
});
```

Send an event to start a run:

```ts
// src/app/api/create-task/route.ts
import { NextResponse } from "next/server";
import { inngest } from "../../../inngest/client";

export async function POST() {
  await inngest.send({
    name: "app/task.created",
    data: { id: "task_001" },
  });

  return NextResponse.json({ message: "Event sent" });
}
```

## Local development

SDK v4 defaults to cloud mode. Set `INNGEST_DEV=1` so the app talks to the local Dev Server.

Install the SDK in your Next.js app:

```bash
npm install inngest
```

Install the Inngest CLI:

```bash
curl -sSfL https://cli.inngest.com/install.sh | sh
```

Start the app with local development mode enabled:

```bash
INNGEST_DEV=1 npm run dev
```

In a second terminal, start the Dev Server against the serve endpoint:

```bash
inngest dev -u http://localhost:3000/api/inngest
```

Open [http://localhost:8288](http://localhost:8288). Confirm **Apps** lists `my-app` and **Functions** lists `process-task`.

Trigger the example event. Either open **Functions**, invoke `process-task` with `{"data":{"id":"task_001"}}`, or send the event from the app:

```bash
curl -X POST http://localhost:3000/api/create-task
```

You can also use **Test Event** in the Dev Server:

```json
{
  "name": "app/task.created",
  "data": {
    "id": "task_001"
  }
}
```

Open **Runs**, select the new run, and inspect `handle-task` and the function output.

If Next.js is not on port 3000, change the `-u` URL to match. More local setup options are in [Local development](https://www.inngest.com/docs/local-development).

## Deployment

In production, use Inngest Cloud or a self-hosted Inngest server as the orchestrator. Inngest Cloud is free to start. For Cloud, set `INNGEST_SIGNING_KEY`. Set `INNGEST_EVENT_KEY` when the app sends events. Sync a `serve()` app after function definitions change.

Inngest functions can run on existing supported infrastructure, including serverless platforms, containers, and long-running servers. Your app hosts the function code. Inngest invokes that code, stores step state, and records traces.

[Inngest Compute](https://www.inngest.com/docs/durable-execution/deploying-functions/inngest-compute) can deploy and run Inngest functions for select accounts. It is currently in early access. Inngest Compute does not host public websites, APIs, or webhook endpoints.

See [Deploying functions](https://www.inngest.com/docs/durable-execution/deploying-functions) for `serve()`, `connect()`, and platform guides.

## Coding agents

These resources help coding agents write, run, inspect, and debug Inngest functions:

```bash
# Claude Code plugin
claude plugin install inngest@anthropic-plugin-directory

# Portable Inngest skills
npx skills add inngest/inngest-skills

# Local Dev Server MCP, after `inngest dev` is running
claude mcp add --transport http inngest-dev http://127.0.0.1:8288/mcp
```

See [Agent plugins and skills](https://www.inngest.com/docs/ai-dev-tools/agent-skills) and [Inngest MCP](https://www.inngest.com/docs/ai-dev-tools/mcp) for Cursor, Codex, and other clients.

## Compatibility

Verified against this package and current TypeScript SDK docs:

- **Node.js:** `>=20` (`engines` in `package.json`)
- **TypeScript:** `>=5.8.0` (optional peer dependency)
- **Runtimes:** Node.js, Bun, Deno, and edge runtimes
- **Framework adapters in this package:** Astro, Bun, Cloudflare, DigitalOcean, Edge, Express, Fastify, H3, Hono, Koa, AWS Lambda, Next.js, Nitro, Node.js, Nuxt, Redwood, Remix, SvelteKit, and Deno Fresh

Browser support applies to selected client APIs, such as Realtime with `inngest/react` and `inngest/realtime`. Defining and serving durable functions is a server-side use of this SDK.

## Contributing

See [CONTRIBUTING.md](https://github.com/inngest/inngest-js/blob/main/packages/inngest/CONTRIBUTING.md).
