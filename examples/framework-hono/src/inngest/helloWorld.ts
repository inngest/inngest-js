import { inngest } from "./client";

export const helloWorld = inngest.createFunction(
  { id: "hello-world", triggers: [{ event: "demo/event.sent" }] },
  async ({ event, step, env }) => {
    // Use "env" to access the Cloudflare Workers environment variables
    // (e.g. env.TEST_ENV_VAR)
    // BindingsMiddleware in middleware.ts adds it to the function context.
    return {
      message: `Hello ${event.name}!`,
    };
  }
);
