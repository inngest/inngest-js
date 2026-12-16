/**
 * @module
 * EXPERIMENTAL: the events a thread subscribes to: the agent's inbox sources
 * and what a run asks it to listen for.
 */

import hashjs from "hash.js";
import type { ThreadListenData, ThreadState } from "../contract.ts";
import type { ThreadListen } from "../thread.ts";
import type { Reduced, ThreadEffect, ThreadSelf } from "./effects.ts";

/**
 * The subscription ID of a listen: the same event and filter give the same ID,
 * so a second listen replaces the first and a drop finds it. A listen the
 * model asked for is known by its own `where`, not by the filter the agent's
 * `scope` made of it, which a drop does not carry.
 */
const listenId = (asked: ThreadListen, filter = asked.if): string => {
  const name = asked.event.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60);
  const hash = hashjs
    .sha256()
    .update(JSON.stringify([asked.event, filter ?? ""]))
    .digest("hex")
    .slice(0, 16);

  return `listen:${name}:${hash}`;
};

const subscribed = (id: string, listen: ThreadListen): ThreadEffect => {
  return {
    kind: "subscribe",
    id,
    event: listen.event,
    ...(listen.if && { if: listen.if }),
  };
};

/**
 * Matches the sources a thread holds to what the agent gives now. A thread
 * watches them from its first arrival, and a source event reaches only a
 * thread that exists, so it never makes one.
 */
export const watched = (self: ThreadSelf, state: ThreadState): Reduced => {
  if (!self.sources || !state.first) {
    return { state, effects: [] };
  }

  const wanted = new Map(
    self.sources({ thread: self.key, event: state.first }).map((source) => {
      return [`source:${listenId(source)}`, source];
    }),
  );
  const held = state.sources ?? [];

  return {
    state: { ...state, sources: [...wanted.keys()] },
    effects: [
      ...held.flatMap((id): ThreadEffect[] => {
        return wanted.has(id) ? [] : [{ kind: "unsubscribe", id }];
      }),
      ...[...wanted].flatMap(([id, source]) => {
        return held.includes(id) ? [] : [subscribed(id, source)];
      }),
    ],
  };
};

/**
 * Forgets a subscription that ran out, so that the next sync subscribes to it
 * again if the agent still wants it. A listen is not held, so it is just gone.
 */
export const expired = (state: ThreadState, id: string): ThreadState => {
  return state.sources?.includes(id)
    ? { ...state, sources: state.sources.filter((held) => held !== id) }
    : state;
};

/**
 * Starts or stops watching for an event a run asked for.
 */
export const listened = (
  state: ThreadState,
  { listen, remove }: ThreadListenData,
): Reduced => {
  const id = listenId(listen, listen.where ?? listen.if);

  return {
    state,
    effects: [remove ? { kind: "unsubscribe", id } : subscribed(id, listen)],
  };
};
