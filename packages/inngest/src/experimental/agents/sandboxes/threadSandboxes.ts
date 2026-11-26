/**
 * @module
 * EXPERIMENTAL: sandboxes that belong to a thread. A thread's sandbox
 * survives across its runs as a snapshot:
 *
 * - the first thing in a run that needs the sandbox restores it from the
 *   thread's newest snapshot, or creates a fresh one when there is none (never
 *   saved, expired, or the name was refused). A run that never touches the
 *   sandbox restores nothing;
 * - when the run ends, a sandbox the run used is paused (the default,
 *   `idle: "pause"`), or snapshotted then destroyed (`idle: "snapshot"`, and
 *   what a pause that failed falls back to). A paused sandbox keeps its disk and
 *   everything in it, so the workspace (a checkout, `node_modules`) comes back
 *   whole with no size cap; the thread's next run resumes it. A run that is
 *   cancelled or times out cannot do that itself, so the cleanup defer it
 *   registered when the sandbox was created does it by sandbox ID.
 *
 * A snapshot is named `thread/<agent>/<sandbox>/<hash of the thread key>/<run
 * ID>`: the run that took it is its generation. A run ID cannot collide with
 * another run's. The generations that saved are a sorted index in the
 * thread's KV scope, scored by when the run started, and the newest is the
 * highest score: adding a member is atomic and removes no other, so a cleanup
 * that saves late never moves the newest generation back. A save deletes the
 * generations older than itself by name. Expiry is the platform's.
 *
 * The thread keeps the ID of its paused sandbox in its KV scope. The next run
 * takes it (one claim, so no two runs resume the same sandbox) and resumes it;
 * a sandbox that is gone or can't be resumed falls back to the newest
 * snapshot, then to a fresh sandbox. The platform decides how long a paused
 * sandbox is kept.
 *
 * Only files survive a snapshot, not running processes. A restored sandbox is created
 * from the snapshot alone: the definition's `environment` and `secrets` are
 * not applied to it, because the platform forbids them together with a
 * `snapshotId` (platform ask: accept them, so a restored sandbox gets the
 * current values). Probed against the platform on 2026-10-28 with the
 * client's validation bypassed: `secrets` is rejected ("snapshot launches
 * cannot select secrets"), `environment` is accepted but a command in the
 * sandbox does not see it, and `vcpu` and `memoryMb` are accepted only
 * when they equal the snapshot's own size. What a run wrote to disk, a token for instance, is in every
 * later run's sandbox.
 *
 * Known gaps, by design: a cancelled run's cleanup can still be running when
 * the thread's next run starts, and that run then restores the previous
 * snapshot (the cancelled run's work is saved a moment later, for the run
 * after); an interrupted command can be mid-write in a cancelled run's
 * snapshot.
 */

import hashjs from "hash.js";
import { StepError } from "../../../components/StepError.ts";
import {
  type SnapshotCacheClient,
  type SnapshotEntry,
  snapshotCache,
} from "../../../components/sandbox/snapshotCache.ts";
import type { DurableSandbox } from "../../../components/sandbox/types.ts";
import type { DeferHandle } from "../../../types.ts";
import { runScore } from "../agent/recovery.ts";

const { sha256 } = hashjs;

/**
 * Where `threadSandboxOwner` keeps what outlives a run. Nothing implements it
 * on loops: a thread that is a loop uses `loopSandboxOwner`.
 */
export interface SandboxStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  index(name: string): {
    add(member: string, score: number): Promise<void>;
    range(options?: {
      max?: number;
      order?: "asc" | "desc";
      limit?: number;
    }): Promise<{ member: string; score: number }[]>;
    remove(member: string): Promise<void>;
  };
}

/**
 * A thread's paused sandbox, and the generation it was paused at.
 */
export interface PausedSandbox {
  id: string;
  generation: string;
}

/**
 * Where a sandbox's shell was left: its directory and environment.
 */
export interface ShellPlace {
  cwd?: string;
  env: Record<string, string>;
  unset: string[];
}

const generationScore = (generation: string): number => {
  return runScore(generation.split(".")[0] ?? generation);
};

const sandboxGenerations = (scope: SandboxStore, ref: string, name: string) => {
  return scope.index(`__sandbox:${ref}:${name}`);
};

const recordSandboxGeneration = async (
  scope: SandboxStore,
  ref: string,
  name: string,
  generation: string,
): Promise<void> => {
  await sandboxGenerations(scope, ref, name).add(
    generation,
    generationScore(generation),
  );
};

const newestSandboxGeneration = async (
  scope: SandboxStore,
  ref: string,
  name: string,
): Promise<string | undefined> => {
  const [newest] = await sandboxGenerations(scope, ref, name).range({
    order: "desc",
    limit: 1,
  });

  return newest?.member;
};

const sandboxReadyKey = (ref: string, name: string, runId: string): string => {
  return `__sandbox-ready:${ref}:${name}:${runId}`;
};

const sandboxPausedKey = (ref: string, name: string): string => {
  return `__sandbox-paused:${ref}:${name}`;
};

const sandboxShellKey = (ref: string, name: string): string => {
  return `__sandbox-shell:${ref}:${name}`;
};

/**
 * What a thread's sandbox becomes when its run is done with it: `"pause"`
 * keeps the sandbox, disk and all, for the thread's next run to resume;
 * `"snapshot"` saves it as a snapshot and destroys it.
 */
export type SandboxIdle = "pause" | "snapshot";

/**
 * What a binding that says nothing about `idle` does.
 */
export const defaultSandboxIdle: SandboxIdle = "pause";

/**
 * The scope of every thread snapshot.
 */
export const threadSnapshotScope = "thread";

/**
 * The generation a snapshot is saved as. A run's first snapshot of a sandbox
 * is the run ID. A sandbox recycled mid-run saves again, and each save is a
 * later generation of the same run (`<run ID>.000001`, `.000002`), which sorts after
 * the one before it.
 */
export const sandboxGeneration = (
  /**
   * The run.
   */
  runId: string,

  /**
   * The run's count of saves and recycles of this sandbox before this
   * snapshot.
   */
  epoch = 0,
): string => {
  return epoch > 0 ? `${runId}.${String(epoch).padStart(6, "0")}` : runId;
};

/**
 * What the cleanup defer is told about a sandbox its run created.
 */
export interface ThreadSandboxCleanup {
  /**
   * The name in the agent's `sandboxes`, such as `work`.
   */
  name: string;
  sandboxId: string;

  /**
   * The run's count of saves and recycles of this sandbox when this one was
   * created. Absent: none.
   */
  epoch?: number;

  /**
   * What the cleanup does with the sandbox. Absent: `"pause"`.
   */
  idle?: SandboxIdle;
}

/**
 * What an agent's sandboxes ask of their thread.
 */
export interface ThreadSandboxOwner {
  /**
   * The snapshots to create the sandbox `name` from, newest first: the
   * thread's newest generation and the one before it, whichever of them still
   * exist. Empty for a fresh sandbox. The sandbox is created from the first, and
   * from the next when the platform says that one is gone (a save deletes
   * older generations, and snapshots expire). Keeping the extra generation
   * costs a second snapshot per thread and sandbox name against the
   * environment's snapshot limit.
   */
  restore(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
  ): Promise<string[]>;

  /**
   * Snapshots a sandbox of this run for the thread's next run. A failed
   * snapshot is a warning on the trace and changes nothing about the run.
   * Returns `false` when nothing was saved, so a caller that is about to
   * destroy the sandbox can keep it instead.
   */
  save(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
    /**
     * The sandbox, still running.
     */
    sandbox: DurableSandbox,

    /**
     * The counter of the run's saves and recycles of this sandbox, which names
     * the generation. Default 0.
     */
    epoch?: number,
    // biome-ignore lint/suspicious/noConfusingVoidType: an owner that returns nothing saved as before
  ): Promise<boolean | undefined | void>;

  /**
   * Claims the sandbox the thread's last run paused, and returns its ID. Only
   * one caller gets it (on the ledger, which has no atomic take, the newest run's claim stands): the record is removed as it is read. Undefined when
   * the thread has none.
   */
  takePaused(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
  ): Promise<string | undefined>;

  /**
   * Pauses a sandbox of this run for the thread's next run and records it.
   * Returns `false` when it could not (the sandbox is still running), so the
   * caller saves and destroys it instead.
   */
  pause(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,

    /**
     * The sandbox, still running.
     */
    sandbox: DurableSandbox,

    /**
     * The counter of the run's saves, pauses and recycles of this sandbox.
     * Default 0.
     */
    epoch?: number,
  ): Promise<boolean>;

  /**
   * Called when creating a sandbox from the thread's snapshot failed (for
   * instance the snapshot was deleted meanwhile) and a fresh one is created
   * instead.
   */
  restoreFailed?(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
    /**
     * What the create failed with.
     */
    error: unknown,
  ): void;

  /**
   * Registers the defer that saves and destroys the sandbox if the run ends
   * without doing it. Abort the handle once the sandbox is destroyed. It
   * saves only a sandbox the run has marked ready.
   */
  guard(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
    /**
     * The sandbox the run just created.
     */
    sandbox: DurableSandbox,

    /**
     * The counter of the run's saves and recycles of this sandbox. Default 0.
     */
    epoch?: number,

    /**
     * What the cleanup does with the sandbox. Default `"pause"`.
     */
    idle?: SandboxIdle,
  ): DeferHandle | undefined;

  /**
   * Forgets the run's ready mark of the sandbox, once the run is done with it.
   */
  release(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
  ): Promise<void>;

  /**
   * The place the thread's last run left the shell of the sandbox `name` in.
   * Undefined when it left none.
   */
  loadShell(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
  ): Promise<ShellPlace | undefined>;

  /**
   * Keeps the shell's place for the thread's next run.
   */
  saveShell(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,

    /**
     * Where the shell is now.
     */
    place: ShellPlace,
  ): Promise<void>;

  /**
   * Marks the sandbox as finished with its skills and setup, so the cleanup
   * may snapshot it: a half set-up sandbox must never become the thread's
   * next one.
   */
  ready(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
  ): Promise<void>;
}

export interface ThreadSandboxOptions {
  client: SnapshotCacheClient;

  /**
   * The agent, as `"appId/functionId"`. Part of every snapshot name, so two
   * agents never share one.
   */
  ref: string;

  /**
   * The thread key.
   */
  thread: string;

  /**
   * The run. It is the generation of every snapshot the run takes.
   */
  runId: string;

  /**
   * The thread's KV scope, which holds the generations of each sandbox.
   */
  scope: SandboxStore;

  /**
   * Runs a lookup once per run, such as `step.run`.
   */
  run: <T>(id: string, fn: () => Promise<T>) => Promise<T>;

  /**
   * Logs a warning, pino style (`logger.warn(data, message)`).
   */
  warn?: (data: Record<string, unknown>, message: string) => void;

  /**
   * Registers the cleanup defer with a sandbox's details.
   */
  defer: (id: string, sandbox: ThreadSandboxCleanup) => DeferHandle;
}

/**
 * The cache entry of a thread's sandbox at one generation.
 */
export const threadSnapshotEntry = (
  /**
   * The agent, as `"appId/functionId"`.
   */
  ref: string,

  /**
   * The thread key.
   */
  thread: string,

  /**
   * The sandbox's name in the agent's `sandboxes`.
   */
  name: string,

  /**
   * The run that took the snapshot.
   */
  generation: string,
): SnapshotEntry => {
  // A thread key is free text, so the name carries its hash: bounded, made of
  // safe characters, and long enough (128 bits) that two threads never share
  // a snapshot.
  const hash = sha256().update(thread).digest("hex").slice(0, 32);

  return {
    scope: threadSnapshotScope,
    key: `${ref}/${name}/${hash}`,
    generation,
  };
};

/**
 * Deletes the ready key. It is housekeeping: its failure must not fail the run
 * or the cleanup, and it is done only once the snapshot is recorded, so a
 * failed save leaves the cleanup able to save.
 */
const forget = async (
  /**
   * The thread's KV scope.
   */
  scope: SandboxStore,
  /**
   * The ready key.
   */
  key: string,
): Promise<void> => {
  try {
    await scope.delete(key);
  } catch (error) {
    if (!(error instanceof StepError)) {
      throw error;
    }
  }
};

/**
 * EXPERIMENTAL: The owner of one run's sandboxes for its thread.
 */
export const threadSandboxOwner = (
  /**
   * The run, its thread and what it uses to remember.
   */
  options: ThreadSandboxOptions,
): ThreadSandboxOwner => {
  const { client, ref, thread, runId, scope } = options;

  return {
    restore: async (name) => {
      // The index range is a KV step, memoized in call order: a replay reads
      // the candidates the first attempt did, even though this run's own saves
      // are in the index by then.
      const newest = await sandboxGenerations(scope, ref, name).range({
        order: "desc",
        limit: 2,
      });
      const cache = snapshotCache(client, { memo: options.run });
      const found: string[] = [];

      for (const { member } of newest) {
        const snapshot = await cache.find(
          threadSnapshotEntry(ref, thread, name, member),
          { stepId: `${name}:thread:restore:${member}` },
        );

        if (snapshot) {
          found.push(snapshot.snapshotId);
        }
      }

      return found;
    },

    save: async (name, sandbox, epoch = 0) => {
      const generation = sandboxGeneration(runId, epoch);
      const suffix = epoch > 0 ? `:g${epoch}` : "";

      try {
        // The older generations are deleted by name below, not by listing
        // every snapshot of the environment.
        const taken = await snapshotCache(client, { memo: options.run }).take(
          threadSnapshotEntry(ref, thread, name, generation),
          (snapshotName, n) => {
            return sandbox.snapshot(
              `${name}:thread:save${suffix}:${n}`,
              snapshotName ? { name: snapshotName } : {},
            );
          },
          { stepId: `${name}:thread:save${suffix}`, replace: false },
        );

        // A snapshot without its name can't be found again.
        if (!taken.named) {
          return false;
        }

        await recordSandboxGeneration(scope, ref, name, generation);
      } catch (error) {
        if (!(error instanceof StepError)) {
          throw error;
        }

        return false;
      }

      // The snapshot is taken and recorded; pruning the older ones is
      // housekeeping, and its failure does not make the save one.
      try {
        const generations = sandboxGenerations(scope, ref, name);
        // Generations of earlier runs, and earlier generations of this run.
        const previous = (
          await generations.range({ max: generationScore(generation) })
        ).filter((entry) => {
          return entry.member < generation;
        });

        // The newest of the older generations stays as a spare: a run that
        // restored it a moment ago may still be creating from it.
        const older = previous.slice(0, -1);

        if (older.length === 0) {
          return true;
        }

        await options.run(`${name}:thread:replace${suffix}`, async () => {
          const cache = snapshotCache(client);

          for (const { member } of older) {
            const found = await cache.find(
              threadSnapshotEntry(ref, thread, name, member),
            );

            if (found) {
              await cache.remove(found.snapshotId);
            }
          }

          return null;
        });

        for (const { member } of older) {
          await generations.remove(member);
        }

        return true;
      } catch (error) {
        if (!(error instanceof StepError)) {
          throw error;
        }

        return true;
      }
    },

    restoreFailed: (name, error) => {
      options.warn?.(
        { ref, thread, sandbox: name, error: String(error) },
        "Restoring the thread's sandbox from its snapshot failed; starting a fresh one",
      );
    },

    takePaused: async (name) => {
      const key = sandboxPausedKey(ref, name);

      // A plain read and delete, with no atomic take anywhere near it.
      //
      // A thread's state has ONE writer - its holder - and this record is per
      // agent, with one live run per agent per thread, so the newest run's
      // claim stands and there is nothing to race. This is the one-writer
      // invariant paying for itself: it bought a simplification rather than
      // costing one. An atomic take added back here would be solving a problem
      // the design has already removed.
      const held = await scope.get<PausedSandbox>(key);

      if (held) {
        await scope.delete(key);
      }

      return held?.id;
    },

    pause: async (name, sandbox, epoch = 0) => {
      const suffix = epoch > 0 ? `:g${epoch}` : "";

      const key = sandboxPausedKey(ref, name);

      try {
        // The record comes first: one that points at a sandbox the pause then
        // failed to stop is harmless (it is resumed as it runs), while a
        // paused sandbox nothing records would be lost.
        const held = await scope.get<PausedSandbox>(key);

        await scope.set(key, {
          id: sandbox.id,
          generation: sandboxGeneration(runId, epoch),
        });

        try {
          await sandbox.pause(`${name}:thread:pause${suffix}`);
        } catch (error) {
          // Back to what the record held, which nothing has replaced.
          if (held) {
            await scope.set(key, held);
          } else {
            await forget(scope, key);
          }

          throw error;
        }

        // A sandbox the record held before is no longer the thread's, so
        // nothing would ever resume or destroy it.
        if (held && held.id !== sandbox.id) {
          await options.run(`${name}:thread:superseded${suffix}`, async () => {
            const found = await (
              client as unknown as CleanupThreadSandboxOptions["client"]
            ).sandboxes.get(held.id);

            await found?.destroy();

            return null;
          });
        }

        return true;
      } catch (error) {
        if (!(error instanceof StepError)) {
          throw error;
        }

        options.warn?.(
          { ref, thread, sandbox: name, error: String(error) },
          "Pausing the thread's sandbox failed; it is saved and destroyed instead",
        );

        return false;
      }
    },

    guard: (name, sandbox, epoch = 0, idle = defaultSandboxIdle) => {
      // A defer ID may be used once per run, so a recycled sandbox's cleanup
      // has an ID of its own.
      return options.defer(
        epoch > 0
          ? `${name}:thread:cleanup:g${epoch}`
          : `${name}:thread:cleanup`,
        {
          name,
          sandboxId: sandbox.id,
          idle,
          ...(epoch > 0 && { epoch }),
        },
      );
    },

    release: async (name) => {
      await forget(scope, sandboxReadyKey(ref, name, runId));
    },

    loadShell: async (name) => {
      return scope.get<ShellPlace>(sandboxShellKey(ref, name));
    },

    saveShell: async (name, place) => {
      await scope.set(sandboxShellKey(ref, name), place);
    },

    ready: async (name) => {
      await scope.set(sandboxReadyKey(ref, name, runId), true);
    },
  };
};

/**
 * What a thread keeps of one of its agent's sandboxes between runs: the
 * machine its last run paused, its newest snapshot, and where the shell was.
 */
export type ThreadSandboxRecord = {
  paused?: string;
  snapshot?: string;
  shell?: ShellPlace;
};

/**
 * A change to a thread's record of a sandbox: a value sets the field and
 * `null` clears it.
 */
export type ThreadSandboxChange = {
  [K in keyof ThreadSandboxRecord]?: ThreadSandboxRecord[K] | null;
};

/**
 * The owner of a thread's sandboxes when the thread is a loop: the records
 * are part of the loop's state. The run is handed them with its first read
 * and sends each change to its thread as it makes it.
 */
export const loopSandboxOwner = (options: {
  client: SnapshotCacheClient;
  ref: string;
  thread: string;

  /**
   * The thread's records as the run's first read found them, by sandbox name.
   */
  held: Record<string, ThreadSandboxRecord>;

  /**
   * Sends a change of the record of the sandbox `name` to the thread.
   */
  write: (
    id: string,
    name: string,
    change: ThreadSandboxChange,
  ) => Promise<void>;
  run: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  warn?: (data: Record<string, unknown>, message: string) => void;
}): ThreadSandboxOwner => {
  const { client, ref, thread, run } = options;

  // What the run has changed is read back from here: the thread hears of a
  // change after the run does.
  const records: Record<string, ThreadSandboxRecord> = structuredClone(
    options.held,
  );
  const write = async (
    id: string,
    name: string,
    change: ThreadSandboxChange,
  ) => {
    const record: Record<string, unknown> = { ...records[name] };

    for (const [field, value] of Object.entries(change)) {
      if (value === null) {
        delete record[field];
      } else {
        record[field] = value;
      }
    }

    records[name] = record as ThreadSandboxRecord;
    await options.write(id, name, change);
  };

  return {
    restore: async (name) => {
      const snapshot = records[name]?.snapshot;

      return snapshot ? [snapshot] : [];
    },

    save: async (name, sandbox, epoch = 0) => {
      const suffix = epoch > 0 ? `:g${epoch}` : "";
      const before = records[name]?.snapshot;

      try {
        const taken = await sandbox.snapshot(`${name}:thread:save${suffix}`);

        await write(`save${suffix}`, name, { snapshot: taken.id });
      } catch (error) {
        if (!(error instanceof StepError)) {
          throw error;
        }

        return false;
      }

      // The snapshot it replaces is no longer the thread's. Removing it is
      // housekeeping, and its failure does not make the save one.
      if (before) {
        try {
          await run(`${name}:thread:replace${suffix}`, async () => {
            await snapshotCache(client).remove(before);

            return null;
          });
        } catch (error) {
          if (!(error instanceof StepError)) {
            throw error;
          }
        }
      }

      return true;
    },

    restoreFailed: (name, error) => {
      options.warn?.(
        { ref, thread, sandbox: name, error: String(error) },
        "Restoring the thread's sandbox from its snapshot failed; starting a fresh one",
      );
    },

    takePaused: async (name) => {
      const paused = records[name]?.paused;

      if (paused) {
        await write("take", name, { paused: null });
      }

      return paused;
    },

    pause: async (name, sandbox, epoch = 0) => {
      const suffix = epoch > 0 ? `:g${epoch}` : "";
      const held = records[name]?.paused;

      try {
        // The record comes first: one that points at a sandbox the pause then
        // failed to stop is harmless (it is resumed as it runs), while a
        // paused sandbox nothing records would be lost.
        await write(`pause${suffix}`, name, { paused: sandbox.id });

        try {
          await sandbox.pause(`${name}:thread:pause${suffix}`);
        } catch (error) {
          await write(`pause${suffix}:undo`, name, { paused: held ?? null });

          throw error;
        }

        return true;
      } catch (error) {
        if (!(error instanceof StepError)) {
          throw error;
        }

        options.warn?.(
          { ref, thread, sandbox: name, error: String(error) },
          "Pausing the thread's sandbox failed; it is saved and destroyed instead",
        );

        return false;
      }
    },

    // Nothing cleans up after a run that ends without closing its sandbox:
    // the machine idles out on the platform.
    guard: () => {
      return undefined;
    },

    release: async () => {},

    loadShell: async (name) => {
      return records[name]?.shell;
    },

    saveShell: async (name, place) => {
      await write("shell", name, { shell: place });
    },

    ready: async () => {},
  };
};

export interface CleanupThreadSandboxOptions {
  client: SnapshotCacheClient & {
    sandboxes: {
      get(sandboxId: string): Promise<{
        snapshot(options: { name?: string }): Promise<{
          id: string;
          createdAt: string;
        }>;
        pause(): Promise<unknown>;
        destroy(): Promise<unknown>;
      } | null>;
    };
  };
  ref: string;
  thread: string;

  /**
   * The run that ended.
   */
  runId: string;
  scope: SandboxStore;
  sandbox: ThreadSandboxCleanup;

  /**
   * Runs `fn` as a step of the cleanup function.
   */
  run: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
}

/**
 * Pauses (the default) or saves and destroys a sandbox whose run ended without
 * doing it (cancelled, timed out, or a destroy that failed). It keeps nothing
 * when the sandbox was not marked ready, or when the thread already has a
 * paused sandbox or snapshot from this run or a newer one, and destroys the
 * sandbox in every case but a successful pause.
 */
export const cleanupThreadSandbox = async (
  /**
   * The ended run, its thread and the sandbox.
   */
  options: CleanupThreadSandboxOptions,
): Promise<void> => {
  const { client, ref, thread, runId, scope, sandbox } = options;
  const readyKey = sandboxReadyKey(ref, sandbox.name, runId);
  const generation = sandboxGeneration(runId, sandbox.epoch);
  const ready = (await scope.get(readyKey)) === true;

  if (ready && (sandbox.idle ?? defaultSandboxIdle) === "pause") {
    const pausedKey = sandboxPausedKey(ref, sandbox.name);
    const held = await scope.get<PausedSandbox>(pausedKey);

    // This sandbox is the one the thread already holds: the run paused it
    // itself and ended before it gave up its cleanup.
    if (held?.id === sandbox.sandboxId) {
      await forget(scope, readyKey);

      return;
    }

    // A newer run's paused sandbox stays the thread's.
    if (!held || held.generation < generation) {
      try {
        const paused = await options.run(
          `${sandbox.name}:thread:pause`,
          async () => {
            const found = await client.sandboxes.get(sandbox.sandboxId);

            if (!found) {
              return false;
            }

            await found.pause();

            return true;
          },
        );

        if (paused) {
          // A newer run may have paused its own sandbox while this one was
          // being paused: its record stays, and this sandbox is not kept.
          const now = await scope.get<PausedSandbox>(pausedKey);

          if (now?.id === sandbox.sandboxId) {
            await forget(scope, readyKey);

            return;
          }

          if (!now || now.generation < generation) {
            await scope.set(pausedKey, { id: sandbox.sandboxId, generation });

            // The sandbox the record held before is no longer the thread's.
            if (now && now.id !== sandbox.sandboxId) {
              await options.run(
                `${sandbox.name}:thread:superseded`,
                async () => {
                  await (await client.sandboxes.get(now.id))?.destroy();

                  return null;
                },
              );
            }

            await forget(scope, readyKey);

            return;
          }
        }
      } catch (error) {
        if (!(error instanceof StepError)) {
          throw error;
        }
      }
    }
  }

  const newest = ready
    ? await newestSandboxGeneration(scope, ref, sandbox.name)
    : undefined;

  if (ready && (!newest || newest < generation)) {
    try {
      const named = await options.run(
        `${sandbox.name}:thread:snapshot`,
        async () => {
          const found = await client.sandboxes.get(sandbox.sandboxId);

          if (!found) {
            return false;
          }

          const taken = await snapshotCache(client).take(
            threadSnapshotEntry(ref, thread, sandbox.name, generation),
            (snapshotName) => {
              return found.snapshot(snapshotName ? { name: snapshotName } : {});
            },
            { replace: false },
          );

          return taken.named;
        },
      );

      if (named) {
        await recordSandboxGeneration(scope, ref, sandbox.name, generation);
      }
    } catch (error) {
      if (!(error instanceof StepError)) {
        throw error;
      }
    }
  }

  await options.run(`${sandbox.name}:thread:destroy`, async () => {
    await (await client.sandboxes.get(sandbox.sandboxId))?.destroy();
  });

  // The sandbox is gone, so nothing will read the ready key again.
  await forget(scope, readyKey);
};
