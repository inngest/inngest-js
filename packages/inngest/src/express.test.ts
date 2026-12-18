import type {
  VercelApiHandler,
  VercelRequest,
  VercelRequestQuery,
  VercelResponse,
} from "@vercel/node";
import express, {
  type RequestHandler as ExpressRequestHandler,
  type Request,
  type Response,
} from "express";
import { assertType, describe, expectTypeOf, it } from "vitest";
import * as ExpressHandler from "./express.ts";
import { Inngest } from "./index.ts";
import { testFramework } from "./test/helpers.ts";

testFramework("Express", ExpressHandler);

testFramework("Express (Vercel)", ExpressHandler, {
  transformReq: (expressReq, res) => {
    const req: Partial<VercelRequest> = {
      body: expressReq.body,
      headers: expressReq.headers,
      query: expressReq.query as VercelRequestQuery,
      method: expressReq.method,
      url: expressReq.url,
    };

    return [req, res];
  },
});

type IsAny<T> = 0 extends 1 & T ? true : false;
type AssertFalse<T extends false> = T;

describe("Express serve() return type", () => {
  it("returns a typed handler compatible with Express and Vercel without being any", () => {
    const inngest = new Inngest({ id: "express-type-test" });
    const handler = ExpressHandler.serve({ client: inngest, functions: [] });

    // Must not return `any` (fixes #1935 / typescript/no-unsafe-argument).
    expectTypeOf(handler).not.toBeAny();
    const isNotAny: AssertFalse<IsAny<typeof handler>> = false;
    assertType<false>(isNotAny);

    // Assignable to Express `RequestHandler` and mountable on `app.use()` / `app.all()`.
    assertType<ExpressRequestHandler>(handler);
    const app = express();
    app.use("/api/inngest", handler);
    app.all("/api/inngest", handler);

    // Assignable to `@vercel/node`'s `VercelApiHandler` and directly callable with Express or Vercel req/res.
    assertType<VercelApiHandler>(handler);
    assertType<(req: Request, res: Response) => Promise<void>>(handler);
    assertType<(req: VercelRequest, res: VercelResponse) => Promise<void>>(
      handler,
    );
  });
});
