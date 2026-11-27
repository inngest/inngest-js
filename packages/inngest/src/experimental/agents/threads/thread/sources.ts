/**
 * @module
 * EXPERIMENTAL: the events a thread subscribes to: the agent's inbox sources
 * and what a run asks it to listen for.
 */

import hashjs from "hash.js";
import type { ThreadListenData, ThreadState } from "../contract.ts";
import type { ThreadListen } from "../thread.ts";
import type { Reduced, ThreadEffect, ThreadSelf } from "./effects.ts";

// A subscription lasts a year at most, and nothing says when it lapses, so a
// thread subscribes to its sources again well before then.
const rewatchAfterMs = 30 * 24 * 60 * 60 * 1000;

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
export const watched = (
  self: ThreadSelf,
  state: ThreadState,
  now: number,
): Reduced => {
  if (!self.sources || !state.first) {
    return { state, effects: [] };
  }

  const wanted = new Map(
    self.sources({ thread: self.key, event: state.first }).map((source) => {
      return [`source:${listenId(source)}`, source];
    }),
  );
  const held = state.sources ?? [];
  const lapsing =
    wanted.size > 0 && now - (state.watched ?? 0) > rewatchAfterMs;

  return {
    state: {
      ...state,
      ...(lapsing && { watched: now }),
      sources: [...wanted.keys()],
    },
    effects: [
      ...held.flatMap((id): ThreadEffect[] => {
        return wanted.has(id) ? [] : [{ kind: "unsubscribe", id }];
      }),
      ...[...wanted].flatMap(([id, source]) => {
        return lapsing || !held.includes(id) ? [subscribed(id, source)] : [];
      }),
    ],
  };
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
