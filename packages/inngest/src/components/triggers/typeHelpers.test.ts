import { describe, test, vi } from "vitest";
import { z } from "zod";
import { Inngest } from "../Inngest.ts";
import { Middleware } from "../middleware/index.ts";
import { cron, eventType, invoke, staticSchema } from "./triggers.ts";
import type { ReceivedEvent, ToReceivedEvent } from "./typeHelpers.ts";

describe("ToReceivedEvent", () => {
  test("function handlers see the serialized event data", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject([
        {
          name: "appointment/booked",
          data: {
            appointments: [{ scheduledFor: "2026-12-21T12:00:00.000Z" }],
          },
        },
      ]);
      return Response.json({ status: 200, ids: ["event-id"] });
    });
    const client = new Inngest({ id: "test", eventKey: "test", fetch });
    const appointment = eventType("appointment/booked", {
      schema: staticSchema<{ appointments: { scheduledFor: Date }[] }>(),
    });
    const reminder = eventType("reminder/created", {
      schema: z.object({ scheduledFor: z.union([z.date(), z.string()]) }),
    });

    const created = appointment.create({
      appointments: [{ scheduledFor: new Date("2026-12-21T12:00:00Z") }],
    });
    expectTypeOf(created.data).toEqualTypeOf<{
      appointments: { scheduledFor: Date }[];
    }>();

    client.createFunction(
      { id: "scheduled-events", triggers: [appointment, reminder] },
      async ({ event }) => {
        if (event.is(appointment)) {
          expectTypeOf(event.data.appointments).toEqualTypeOf<
            { scheduledFor: string }[]
          >();
        }
        if (event.name === "reminder/created") {
          expectTypeOf(event.data.scheduledFor).toEqualTypeOf<string>();
        }
      },
    );

    await client.send(created);
    expect(fetch).toHaveBeenCalledOnce();
  });

  test("handlers retain unknown arrays from both static and validating schemas", () => {
    const staticEvent = eventType("static/items", {
      schema: staticSchema<{ items: unknown[] }>(),
    });
    const validatedEvent = eventType("validated/items", {
      schema: z.object({ items: z.array(z.unknown()) }),
    });

    new Inngest({ id: "test" }).createFunction(
      { id: "unknown-items", triggers: [staticEvent, validatedEvent] },
      ({ event }) => {
        if (event.is(staticEvent)) {
          expectTypeOf(event.data.items).toEqualTypeOf<unknown[]>();
        }
        if (event.name === "validated/items") {
          expectTypeOf(event.data.items).toEqualTypeOf<unknown[]>();
        }
      },
    );
  });

  test("input middleware can restore the schema's Date type", () => {
    class RestoreDates extends Middleware.BaseMiddleware {
      readonly id = "test:restore-dates";

      override transformFunctionInput(
        arg: Middleware.TransformFunctionInputArgs,
      ): Middleware.TransformFunctionInputArgs {
        const restore = <TEvent extends { data?: unknown }>(event: TEvent) => {
          const data = event.data as { scheduledFor: string };
          return {
            ...event,
            data: { scheduledFor: new Date(data.scheduledFor) },
          };
        };
        const [first, ...rest] = arg.ctx.events;
        return {
          ...arg,
          ctx: {
            ...arg.ctx,
            event: restore(arg.ctx.event),
            events: [restore(first), ...rest.map(restore)],
          },
        };
      }
    }

    const reminder = eventType("reminder/created", {
      schema: z.object({ scheduledFor: z.date() }),
    });

    const client = new Inngest({ id: "test", middleware: [RestoreDates] });
    client.createFunction(
      { id: "client-middleware", triggers: [reminder] },
      ({ event }) => {
        expectTypeOf(event.data.scheduledFor).toEqualTypeOf<Date>();
      },
    );

    new Inngest({ id: "test" }).createFunction(
      {
        id: "function-middleware",
        triggers: [reminder],
        middleware: [RestoreDates],
      },
      ({ event, events }) => {
        if (event.is(reminder)) {
          expectTypeOf(event.data.scheduledFor).toEqualTypeOf<Date>();
        }
        expectTypeOf(events[0].data.scheduledFor).toEqualTypeOf<Date>();
      },
    );
  });

  test("single event", () => {
    const triggers = [
      eventType("event-1", { schema: z.object({ a: z.string() }) }),
    ] as const;

    type ReceivedEvents = ToReceivedEvent<typeof triggers>;
    expectTypeOf<ReceivedEvents>().not.toBeAny();
    expectTypeOf<ReceivedEvents>().toExtend<
      [
        ReceivedEvent<"event-1", { a: string }>,
        ReceivedEvent<"inngest/function.invoked", { a: string }>,
      ]
    >();
  });

  test("single cron trigger", () => {
    const triggers = [cron("* * * * *")] as const;

    type ReceivedEvents = ToReceivedEvent<typeof triggers>;
    expectTypeOf<ReceivedEvents>().not.toBeAny();
    expectTypeOf<ReceivedEvents>().toExtend<
      [
        ReceivedEvent<"inngest/scheduled.timer", {}>,
        ReceivedEvent<"inngest/function.invoked", {}>,
      ]
    >();
  });

  test("multiple cron triggers", () => {
    // Multiple cron triggers are merged

    const triggers = [cron("* * * * *"), cron("0 0 * * *")] as const;

    type ReceivedEvents = ToReceivedEvent<typeof triggers>;
    expectTypeOf<ReceivedEvents>().not.toBeAny();
    expectTypeOf<ReceivedEvents>().toExtend<
      [
        ReceivedEvent<"inngest/scheduled.timer", {}>,
        ReceivedEvent<"inngest/function.invoked", {}>,
      ]
    >();
  });

  test("multiple event and cron triggers", () => {
    const triggers = [
      eventType("event-1", { schema: z.object({ a: z.string() }) }),
      cron("* * * * *"),
      cron("0 0 * * *"),
      eventType("event-2", { schema: z.object({ b: z.number() }) }),
    ] as const;

    type ReceivedEvents = ToReceivedEvent<typeof triggers>;
    expectTypeOf<ReceivedEvents>().not.toBeAny();
    expectTypeOf<ReceivedEvents>().toExtend<
      [
        ReceivedEvent<"event-1", { a: string }>,
        ReceivedEvent<"inngest/scheduled.timer", {}>,
        ReceivedEvent<"event-2", { b: number }>,
        ReceivedEvent<
          "inngest/function.invoked",
          { a: string } | { b: number }
        >,
      ]
    >();
  });

  test("single invoke trigger", () => {
    const triggers = [invoke(z.object({ a: z.string() }))] as const;

    type ReceivedEvents = ToReceivedEvent<typeof triggers>;
    expectTypeOf<ReceivedEvents>().not.toBeAny();
    expectTypeOf<ReceivedEvents>().toEqualTypeOf<
      [ReceivedEvent<"inngest/function.invoked", { a: string }>]
    >();
  });

  test("multiple invoke triggers", () => {
    // Multiple invoke triggers are merged

    const triggers = [
      invoke(z.object({ a: z.string() })),
      invoke(z.object({ b: z.number() })),
    ] as const;

    type ReceivedEvents = ToReceivedEvent<typeof triggers>;
    expectTypeOf<ReceivedEvents>().not.toBeAny();
    expectTypeOf<ReceivedEvents>().toEqualTypeOf<
      [ReceivedEvent<"inngest/function.invoked", { a: string } | { b: number }>]
    >();
  });

  test("with condition", () => {
    const triggers = [
      {
        event: eventType("event-1", { schema: z.object({ a: z.string() }) }),
        if: "event.data.a == 'bar'",
      },
    ] as const;

    type ReceivedEvents = ToReceivedEvent<typeof triggers>;
    expectTypeOf<ReceivedEvents>().not.toBeAny();
    expectTypeOf<ReceivedEvents>().toExtend<
      [
        ReceivedEvent<"event-1", { a: string }>,
        ReceivedEvent<"inngest/function.invoked", { a: string }>,
      ]
    >();
  });
});
