/**
 * @module
 * EXPERIMENTAL: topologies. Every member of a shared thread can read all of
 * it, so a topology has one job: for each new entry, say which members it
 * wakes.
 */

import {
  type AgentRef,
  addressOfRef,
  type SharedThreadEntry,
  type SharedThreadMember,
} from "./sharedThread.ts";

/**
 * What a topology is asked about: an entry that is about to join the log.
 */
export interface TopologyContext {
  /**
   * The new entry: who wrote it and what it says.
   */
  entry: SharedThreadEntry;

  /**
   * The thread's members.
   */
  members: SharedThreadMember[];

  /**
   * The log before this entry, oldest first.
   */
  entries: readonly SharedThreadEntry[];
}

/**
 * EXPERIMENTAL: how a board routes its threads: which members each new entry
 * wakes. Use one of `agents.topology`, or write your own:
 *
 * ```ts
 * const roundRobin: Topology = {
 *   name: "round-robin",
 *   wakes: ({ entry, members }) => {
 *     const next = members[entry.seq % members.length];
 *
 *     return next ? [next.agent] : [];
 *   },
 * };
 * ```
 *
 * `wakes` runs once for each entry, where the thread lives, so keep it quick
 * and free of side effects. The author of an entry is never woken by it,
 * whatever `wakes` returns, and agents that are not members are ignored.
 */
export interface Topology {
  /**
   * What the topology is called, for the UI and for logs.
   */
  name: string;

  /**
   * The members the entry wakes.
   */
  wakes(context: TopologyContext): readonly AgentRef[] | Promise<AgentRef[]>;
}

/**
 * Options of `agents.topology.hubAndSpoke()`.
 */
export interface HubAndSpokeOptions {
  /**
   * The agent in the middle. A function works too, for a hub that is defined
   * after its board: `hub: () => lead`.
   */
  hub: AgentRef | (() => AgentRef);
}

/**
 * EXPERIMENTAL: the topologies that come with boards, as `agents.topology`.
 */
export interface Topologies {
  /**
   * Every entry wakes every member. The default.
   *
   * ```ts
   * agents.board({ id: "billing", topology: agents.topology.everyone() });
   * ```
   */
  everyone(): Topology;

  /**
   * One agent in the middle. A post, and anything a spoke says, wakes only
   * the hub. What the hub says wakes every spoke. Spokes never wake each
   * other, though each still reads everything when it is woken.
   *
   * ```ts
   * agents.board({
   *   id: "billing",
   *   topology: agents.topology.hubAndSpoke({ hub: () => lead }),
   * });
   * ```
   */
  hubAndSpoke(options: HubAndSpokeOptions): Topology;
}

export const topologies: Topologies = {
  everyone() {
    return {
      name: "everyone",
      wakes: ({ members }) => {
        return members.map((member) => {
          return member.agent;
        });
      },
    };
  },
  hubAndSpoke({ hub }) {
    return {
      name: "hub-and-spoke",
      wakes: ({ entry, members }) => {
        const middle = addressOfRef(typeof hub === "function" ? hub() : hub);
        const fromHub =
          entry.from.kind === "agent" && entry.from.agent === middle;

        return fromHub
          ? members.map((member) => {
              return member.agent;
            })
          : [middle];
      },
    };
  },
};
