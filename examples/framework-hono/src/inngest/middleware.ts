import type { Context } from "hono";
import { Middleware } from "inngest";

type WorkerBindings = Record<string, unknown>;

export class BindingsMiddleware extends Middleware.BaseMiddleware {
  readonly id = "cloudflare-worker-bindings";
  #bindings: WorkerBindings = {};

  override async wrapRequest({ next, requestArgs }: Middleware.WrapRequestArgs) {
    // The Hono adapter passes the Hono context as the first request argument.
    const context = requestArgs[0] as Context<{ Bindings: WorkerBindings }>;
    this.#bindings = context.env;
    return next();
  }

  override transformFunctionInput(
    args: Middleware.TransformFunctionInputArgs,
  ): Middleware.TransformFunctionInputArgs & { ctx: { env: WorkerBindings } } {
    return { ...args, ctx: { ...args.ctx, env: this.#bindings } };
  }
}
