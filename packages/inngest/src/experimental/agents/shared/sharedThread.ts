/**
 * @module
 * EXPERIMENTAL: shared threads. A shared thread is one log that several
 * agents read and write. Whoever writes to it only says what; who that wakes
 * is never the writer's call: every entry wakes every member, unless the
 * thread was made with `agents.threads()` and a `wakes` rule of its own.
 *
 * ```ts
 * const incident = agents.thread("incident-42");
 *
 * await incident.add(refunds, fraud);
 * await incident.message("Charge failed for cus_123");
 *
 * const { entries } = await incident.read();
 * ```
 *
 * Each member takes part from a private thread of its own, so its tools, its
 * sandboxes and its talk with its model stay private. What its run returns is
 * its reply: the shared thread appends it like any other entry. A run that
 * returns nothing stays silent.
 */

import type { Inngest } from "../../../components/Inngest.ts";
import type { InngestFunction } from "../../../components/InngestFunction.ts";
import { step } from "../../../components/InngestStepTools.ts";
import { createObject } from "../../../components/ObjectFunction.ts";
import {
  eventType,
  staticSchema,
} from "../../../components/triggers/triggers.ts";
import { nextCount } from "../agent/executionCounter.ts";
import { listenFilter } from "../agent/listenSources.ts";
import {
  type AgentMessageResultData,
  agentMessage,
  agentMessageResult,
} from "../inbox/events.ts";
import type { Json } from "../json.ts";
import { stepContext } from "../threads/thread.ts";

/**
 * An agent, wherever one is named: the agent itself, or its address
 * (`"<appId>/<agentId>"`) for an agent of another app.
 */
export type AgentRef = string | { readonly address: string };

/**
 * A member to add to a shared thread: an agent, or an agent with how it takes
 * part.
 *
 * ```ts
 * await thread.add(
 *   fraud,
 *   { agent: refunds, brief: "Decide whether this needs a refund." },
 * );
 * ```
 */
export type SharedThreadMemberInput =
  | AgentRef
  | {
      /**
       * The agent to add.
       */
      agent: AgentRef;

      /**
       * Why this agent is in the thread, in a sentence. It is shown to the
       * agent with every message the thread brings it.
       */
      brief?: string;

      /**
       * The key of the agent's own thread that takes part: one it already
       * has, with everything that thread knows. What the shared thread says
       * arrives there as messages, and what the agent answers them with is
       * its reply. Left out, the agent takes part from a fresh thread of its
       * own.
       *
       * An agent brings the thread it is running in like this:
       *
       * ```ts
       * agents.agent({ id: "refunds" }, async ({ thread }) => {
       *   await agents
       *     .thread("incident-42")
       *     .add({ agent: refunds, thread: thread.key });
       * });
       * ```
       */
      thread?: string;
    };

/**
 * A member of a shared thread, as `read()` gives it.
 */
export interface SharedThreadMember {
  /**
   * The agent's address, `"<appId>/<agentId>"`.
   */
  agent: string;

  /**
   * Why the agent is in the thread.
   */
  brief?: string;

  /**
   * The key of the agent's own thread that takes part. Absent for a fresh
   * thread the shared thread made for it.
   */
  thread?: string;
}

/**
 * Who wrote an entry of a shared thread.
 *
 * - `agent`: a member, by replying.
 * - `event`: an event the thread listens for.
 * - `caller`: whoever called `message()`.
 */
export type SharedThreadAuthor =
  | { kind: "agent"; agent: string }
  | { kind: "event"; event: string }
  | { kind: "caller" };

/**
 * One entry of a shared thread's log.
 */
export interface SharedThreadEntry {
  /**
   * The entry's place in the log, counted from 1.
   */
  seq: number;

  /**
   * When the thread appended it, in milliseconds since the epoch.
   */
  at: number;

  /**
   * Who wrote it.
   */
  from: SharedThreadAuthor;

  /**
   * What it says: text or JSON. For an event, its data.
   */
  content: Json;

  /**
   * The addresses of the members it woke.
   */
  woke: string[];
}

/**
 * What `read()` gives: the thread as it stands.
 */
export interface SharedThreadSnapshot {
  /**
   * The log, oldest first.
   */
  entries: SharedThreadEntry[];

  /**
   * The thread's members.
   */
  members: SharedThreadMember[];
}

/**
 * Which events a `listen()` takes: paths into the arriving event and the
 * values they must have.
 */
export type SharedThreadWhere = Record<string, string | number | boolean>;

/**
 * What a `wakes` rule is asked about: an entry that is about to join the log.
 */
export interface SharedThreadWakesContext {
  /**
   * The new entry: who wrote it and what it says.
   */
  entry: SharedThreadEntry;

  /**
   * The thread's members.
   */
  members: SharedThreadMember[];

  /**
   * The members but the entry's author. Waking the author too is allowed, but
   * a rule that always does so never lets the thread go quiet.
   */
  others: SharedThreadMember[];

  /**
   * The log before this entry, oldest first.
   */
  entries: readonly SharedThreadEntry[];
}

/**
 * EXPERIMENTAL: which members a new entry wakes. It runs once for each entry,
 * where the thread lives, so keep it quick and free of side effects. Agents that
 * are not members are ignored.
 */
export type SharedThreadWakes = (
  context: SharedThreadWakesContext,
) => readonly AgentRef[] | Promise<readonly AgentRef[]>;

/**
 * EXPERIMENTAL: a handle to a shared thread: one log that several agents read
 * and write. Made with `agents.thread(key)`.
 *
 * The handle is only an address. Nothing exists until something is done with
 * it, and two handles with the same key are the same thread, from any
 * function of any app in the environment.
 *
 * Every method works inside an Inngest function, where it is a step and a
 * replay does it once, and outside one, such as in an API route.
 */
export interface SharedThread {
  /**
   * The thread's key.
   */
  readonly key: string;

  /**
   * Adds members. Adding an agent that is already a member updates its
   * `brief` or `thread`, and keeps what is left out. A member that joins a thread with something in it is woken to
   * catch up on the whole log, if the latest entry is one that wakes it.
   *
   * ```ts
   * await thread.add(refunds, fraud);
   * await thread.add({ agent: comms, brief: "Tell the customer." });
   * ```
   */
  add(...members: SharedThreadMemberInput[]): Promise<void>;

  /**
   * Removes members. A removed member is woken by nothing more, and a reply
   * it is still writing is dropped.
   */
  remove(...members: AgentRef[]): Promise<void>;

  /**
   * Appends a message to the log. The sender says what and never who: the
   * thread wakes its members to read it, all of them, or the ones its
   * `wakes` rule picks.
   *
   * ```ts
   * await thread.message("Charge failed for cus_123");
   * ```
   *
   * It returns once the message is sent. Replies are not waited for: they
   * arrive in the log, which `read()` gives.
   */
  message(content: Json): Promise<void>;

  /**
   * Has the thread watch for an event. Each one that arrives is appended to
   * the log as an entry, like a message. The thread holds the
   * subscription, so it outlives the function that asked for it.
   *
   * ```ts
   * await thread.listen(chargeRefunded, { "data.customer": "cus_123" });
   * ```
   *
   * @param event The event to watch for, by name or as an event type.
   * @param where Which of those events to take. Left out, every event of
   * that name is taken.
   */
  listen(
    event: string | { readonly name: string },
    where?: SharedThreadWhere,
  ): Promise<void>;

  /**
   * Has the thread stop watching an event. `event` and `where` must be the
   * ones it was asked to watch with.
   */
  unlisten(
    event: string | { readonly name: string },
    where?: SharedThreadWhere,
  ): Promise<void>;

  /**
   * Reads the thread as it stands: its log and its members. A thread nothing
   * has been done with reads as empty.
   */
  read(): Promise<SharedThreadSnapshot>;
}

/**
 * The address of an agent, however it was named.
 */
export const addressOfRef = (ref: AgentRef): string => {
  return typeof ref === "string" ? ref : ref.address;
};

/**
 * The ID of the object that holds every shared thread of an app.
 */
export const sharedThreadObjectId = "shared-thread";

/**
 * What a handle asks of a shared thread.
 */
type SharedThreadRequest = {
  /**
   * The app whose object holds the thread.
   */
  app: string;
  thread: string;

  /**
   * The `agents.threads()` the thread belongs to, whose `wakes` routes it.
   */
  set?: string;
} & (
  | { op: "message"; content: Json }
  | { op: "add"; members: SharedThreadMember[] }
  | { op: "remove"; members: string[] }
  | { op: "listen" | "unlisten"; event: string; where?: SharedThreadWhere }
);

/**
 * Everything a handle sends to a shared thread.
 */
const sharedThreadRequest = eventType("agent/thread.shared", {
  schema: staticSchema<SharedThreadRequest>(),
});

/**
 * What the object keeps for each shared thread.
 */
type SharedThreadState = {
  entries: SharedThreadEntry[];

  /**
   * The ID of the `agents.threads()` the thread belongs to.
   */
  set?: string;

  /**
   * Members by address. `read` is the `seq` up to which the thread has
   * brought the member the log.
   */
  members: Record<string, SharedThreadMember & { read: number }>;

  /**
   * The events the thread watches, by subscription ID.
   */
  listens: Record<string, { event: string }>;

  /**
   * The runs whose reply is in the log. A run that read two messages reports
   * once for each, with the same output.
   */
  replied: string[];
};

/**
 * A subscription ID: safe in a URL path, which is where the object reads an
 * inbox from.
 */
const subscriptionId = (kind: "listen", of: string): string => {
  let hash = 5381;

  for (const char of of) {
    hash = (Math.imul(hash, 33) ^ char.charCodeAt(0)) >>> 0;
  }

  return `${kind}-${of.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 60)}-${hash.toString(36)}`;
};

const repliesId = "replies";

/**
 * What a member answers to stay silent. A word, not an empty message: models
 * rarely manage to say nothing at all.
 */
const PASS = "PASS";

const passes = (output: string): boolean => {
  const said = output.trim();

  // Only the word itself may be dressed up, as in "**PASS.**": what is left of
  // another reply says nothing, since \W is every letter outside ASCII.
  return (
    said === "" || said.replace(/^[\W_]+|[\W_]+$/g, "").toUpperCase() === PASS
  );
};

/**
 * What the ID of every message a shared thread sends its members starts
 * with. `msg:` has the member's run tell the thread how it ended.
 */
const replyPrefix = (key: string): string => {
  return `msg:shared:${encodeURIComponent(key)}:`;
};

const listenId = (event: string, where?: SharedThreadWhere): string => {
  const pairs = Object.entries(where ?? {}).sort(([a], [b]) => {
    return a.localeCompare(b);
  });

  return subscriptionId("listen", `${event}:${JSON.stringify(pairs)}`);
};

const nameOf = (address: string): string => {
  return address.slice(address.indexOf("/") + 1);
};

const authorName = (from: SharedThreadAuthor): string => {
  switch (from.kind) {
    case "agent":
      return nameOf(from.agent);
    case "event":
      return `event ${from.event}`;
    case "caller":
      return "someone outside the thread";
  }
};

/**
 * What the thread brings a member it wakes: the entries the member has not
 * read, with who wrote each, and how its reply is treated.
 */
const brief = (
  key: string,
  member: SharedThreadMember,
  members: string[],
  unread: SharedThreadEntry[],
): string => {
  const others = members
    .filter((address) => {
      return address !== member.agent;
    })
    .map(nameOf);

  return [
    `You are ${nameOf(member.agent)}, a member of the shared thread "${threadName(key)}".`,
    others.length > 0
      ? `The other members are: ${others.join(", ")}.`
      : "You are its only member.",
    ...(member.brief ? [`Why you are here: ${member.brief}`] : []),
    "",
    "New in the thread:",
    ...unread.map((entry) => {
      const text =
        typeof entry.content === "string"
          ? entry.content
          : JSON.stringify(entry.content);

      return `[${entry.seq}] ${authorName(entry.from)}: ${text}`;
    }),
    "",
    `Your final answer is posted to the thread for the other members to read, and may wake them. If you have nothing to add, answer with exactly ${PASS} and nothing else: it is not posted and wakes nobody. Do not post only to agree or acknowledge, unless the reason you are here asks for it.`,
  ].join("\n");
};

/**
 * The private thread a member takes part in a shared thread from.
 */
const memberThreadKey = (key: string): string => {
  return `shared:${key}`;
};

/**
 * The object behind every shared thread of an app: one instance per key. It
 * keeps the log and the members, and brings each woken member the entries it
 * has not read as a message to a private thread of that member.
 */
export const createSharedThreadObject = (
  client: Inngest.Any,

  /**
   * The rule of an `agents.threads()` of this app, by its ID.
   */
  wakesOf: (set: string) => SharedThreadWakes | undefined,
): InngestFunction.Any => {
  return createObject(
    client,
    {
      id: sharedThreadObjectId,
      retries: 3,
      triggers: [
        {
          event: sharedThreadRequest.name,
          if: `event.data.app == ${JSON.stringify(client.id)}`,
        },
      ],
      key: "event.data.thread",
      state: {
        entries: [],
        members: {},
        listens: {},
        replied: [],
      } as SharedThreadState,
    },
    async ({ event, input, state, step, object }) => {
      const key = input.key;
      const now = event.ts ?? Date.now();

      type Member = SharedThreadState["members"][string];

      // The members an entry wakes: all but its author, or the ones the
      // thread's own rule picks.
      const wokenBy = async (
        entry: SharedThreadEntry,
        earlier: readonly SharedThreadEntry[],
      ): Promise<Member[]> => {
        const members = Object.values(state.members);
        const others = members.filter((member) => {
          return !(
            entry.from.kind === "agent" && entry.from.agent === member.agent
          );
        });
        const wakes = state.set ? wakesOf(state.set) : undefined;

        if (!wakes) {
          return others;
        }

        const picked = new Set(
          (
            await wakes({
              entry,
              members: members.map(publicMember),
              others: others.map(publicMember),
              entries: earlier,
            })
          ).map(addressOfRef),
        );

        return members.filter((member) => {
          return picked.has(member.agent);
        });
      };

      // Brings each member what it has not read, as a message to its private
      // thread.
      const wake = async (woken: Member[], stepId: string) => {
        const seq = state.entries.length;
        const addresses = Object.keys(state.members);
        const messages = woken.map((member) => {
          const unread = state.entries.slice(member.read);

          member.read = seq;

          return agentMessage.create(
            {
              agent: member.agent,
              thread: member.thread ?? memberThreadKey(key),
              content: brief(key, member, addresses, unread),
              from: { kind: "function", id: sharedThreadObjectId, key },
            },
            { id: `${replyPrefix(key)}${seq}:${member.agent}` },
          );
        });

        if (messages.length > 0) {
          // One subscription hears every reply: an object may hold only a
          // few.
          object.subscribe(repliesId, {
            event: agentMessageResult,
            if: `async.data.id.startsWith(${JSON.stringify(replyPrefix(key))})`,
          });
          await step.sendEvent(stepId, messages);
        }
      };

      const append = async (from: SharedThreadAuthor, content: Json) => {
        const entry: SharedThreadEntry = {
          seq: state.entries.length + 1,
          at: now,
          from,
          content,
          woke: [],
        };
        const woken = await wokenBy(entry, state.entries);

        entry.woke = woken.map((member) => {
          return member.agent;
        });
        state.entries.push(entry);

        await wake(woken, `wake:${entry.seq}`);
      };

      if (input.kind === "expired" && input.id) {
        delete state.listens[input.id];

        return;
      }

      if (input.kind === "subscription" && input.id) {
        const id = input.id;
        const taken = (await object.inbox(id).take()) ?? [];
        for (const arrived of taken) {
          const listened = state.listens[id];

          if (listened) {
            await append(
              { kind: "event", event: listened.event },
              (arrived.data ?? null) as Json,
            );

            continue;
          }

          const result = arrived.data as AgentMessageResultData;
          const replier = result.id
            .slice(replyPrefix(key).length)
            .replace(/^\d+:/, "");
          const silent =
            result.status !== "completed" ||
            result.output === undefined ||
            result.output === null ||
            (typeof result.output === "string" && passes(result.output));

          if (
            silent ||
            !state.members[replier] ||
            state.replied.includes(result.run_id)
          ) {
            continue;
          }

          state.replied = [...state.replied, result.run_id].slice(-200);

          await append(
            { kind: "agent", agent: replier },
            result.output as Json,
          );
        }

        return;
      }

      if (input.kind !== "event" || event.name !== sharedThreadRequest.name) {
        return;
      }

      const request = event.data as SharedThreadRequest;

      if (request.set) {
        state.set = request.set;
      }

      switch (request.op) {
        case "add": {
          const added = request.members.filter((member) => {
            return !state.members[member.agent];
          });

          for (const member of request.members) {
            const known = state.members[member.agent];
            // Another thread to take part from has read nothing yet.
            const moved =
              member.thread !== undefined && member.thread !== known?.thread;

            state.members[member.agent] = {
              ...known,
              ...member,
              read: moved ? 0 : (known?.read ?? 0),
            };
          }

          // A member that joins a thread with something in it catches up, if
          // the latest entry is one that wakes it. So a post and its members
          // can arrive in either order.
          const latest = state.entries.at(-1);

          if (latest && added.length > 0) {
            const joined = (
              await wokenBy(latest, state.entries.slice(0, -1))
            ).filter((member) => {
              return added.some((one) => {
                return one.agent === member.agent;
              });
            });

            latest.woke.push(
              ...joined.map((member) => {
                return member.agent;
              }),
            );
            await wake(joined, `wake:${latest.seq}:joined:${event.id}`);
          }

          return;
        }

        case "remove":
          for (const address of request.members) {
            delete state.members[address];
          }

          return;

        case "listen": {
          const id = listenId(request.event, request.where);
          const filter = listenFilter(request.where);

          state.listens[id] = { event: request.event };
          object.subscribe(id, {
            event: request.event,
            ...(filter && { if: filter }),
          });

          return;
        }

        case "unlisten": {
          const id = listenId(request.event, request.where);

          delete state.listens[id];
          object.unsubscribe(id);

          return;
        }

        case "message": {
          await append({ kind: "caller" }, request.content);

          return;
        }
      }
    },
  );
};

const eventName = (event: string | { readonly name: string }): string => {
  const name = typeof event === "string" ? event : event.name;

  if (
    name.includes("*") ||
    name.startsWith("agent/") ||
    name.startsWith("inngest/")
  ) {
    throw new Error(
      `A shared thread cannot listen for "${name}": wildcards and the events of the agent layer and of the platform are not allowed.`,
    );
  }

  return name;
};

const memberOf = (input: SharedThreadMemberInput): SharedThreadMember => {
  if (typeof input === "string" || "address" in input) {
    return { agent: addressOfRef(input) };
  }

  return {
    agent: addressOfRef(input.agent),
    ...(input.brief !== undefined && { brief: input.brief }),
    ...(input.thread !== undefined && { thread: input.thread }),
  };
};

const publicMember = ({
  read: _read,
  ...member
}: SharedThreadMember & { read?: number }): SharedThreadMember => {
  return member;
};

type Op = SharedThreadRequest extends infer R
  ? R extends unknown
    ? Omit<R, "app" | "thread" | "set">
    : never
  : never;

/**
 * The key a thread is stored under. The threads of a set and those of none
 * never meet: a set's ID has no `:` and is not empty.
 */
const threadKey = (name: string, set = ""): string => {
  return `${set}:${name}`;
};

/**
 * What a thread is called by whoever made it.
 */
const threadName = (key: string): string => {
  return key.slice(key.indexOf(":") + 1);
};

/**
 * Makes the handle to a shared thread.
 * @param client Inngest client.
 * @param name The thread's key.
 * @param set The ID of the `agents.threads()` the thread belongs to.
 */
export const sharedThreadHandle = (
  client: Inngest.Any,
  name: string,
  set?: string,
): SharedThread => {
  const key = threadKey(name, set);
  const send = async (op: Op) => {
    const request = {
      app: client.id,
      thread: key,
      ...(set && { set }),
      ...op,
    } as SharedThreadRequest;
    const event = sharedThreadRequest.create(request);
    const execution = stepContext();

    if (execution) {
      const n = nextCount(execution.instance, "thread.shared");

      await step.sendEvent(`thread.shared:${key}:${request.op}:${n}`, event);
    } else {
      await client.send(event);
    }
  };

  return {
    key: name,
    async add(...members) {
      await send({ op: "add", members: members.map(memberOf) });
    },
    async remove(...members) {
      await send({
        op: "remove",
        members: members.map(addressOfRef),
      });
    },
    async message(content) {
      await send({ op: "message", content });
    },
    async listen(event, where) {
      await send({
        op: "listen",
        event: eventName(event),
        ...(where && { where }),
      });
    },
    async unlisten(event, where) {
      await send({
        op: "unlisten",
        event: eventName(event),
        ...(where && { where }),
      });
    },
    async read() {
      const result = await client["inngestApi"].getObjectState(
        client.id,
        sharedThreadObjectId,
        key,
      );

      if (!result.ok) {
        throw new Error(
          `Could not read the shared thread "${name}": ${result.error?.error}`,
        );
      }

      const state = result.value.state as SharedThreadState | null | undefined;

      return {
        entries: state?.entries ?? [],
        members: Object.values(state?.members ?? {}).map(publicMember),
      };
    },
  };
};
