/**
 * @module
 * EXPERIMENTAL: sandboxes that belong to a thread. A thread's sandbox
 * survives across its runs:
 *
 * - the first thing in a run that needs the sandbox resumes the machine the
 *   thread's last run paused, or creates one from the thread's snapshot, or
 *   creates a fresh one when there is neither (or neither can be used). A run
 *   that never touches the sandbox restores nothing;
 * - when the run ends, a sandbox the run used is paused (the default,
 *   `idle: "pause"`), or snapshotted then destroyed (`idle: "snapshot"`, and
 *   what a pause that failed falls back to). A paused sandbox keeps its disk and
 *   everything in it, so the workspace (a checkout, `node_modules`) comes back
 *   whole with no size cap.
 *
 * What outlives the run is a record per sandbox name in the thread's state:
 * the paused machine, the snapshot and where the shell was. The run is handed
 * the records with its first read and sends each change to its thread. The
 * thread destroys what it still holds when it ends. Nothing cleans up after a
 * run that is cancelled or times out with its sandbox open: the machine idles
 * out on the platform.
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
 */

import { StepError } from "../../../components/StepError.ts";
import {
  type SnapshotCacheClient,
  snapshotCache,
} from "../../../components/sandbox/snapshotCache.ts";
import type { DurableSandbox } from "../../../components/sandbox/types.ts";
import type { DeferHandle } from "../../../types.ts";

/**
 * Where a sandbox's shell was left: its directory and environment.
 */
export interface ShellPlace {
  cwd?: string;
  env: Record<string, string>;
  unset: string[];
}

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
 * What an agent's sandboxes ask of their thread.
 */
export interface ThreadSandboxOwner {
  /**
   * The snapshots to create the sandbox `name` from, newest first. Empty for
   * a fresh sandbox. The sandbox is created from the first, and from the next
   * when the platform says that one is gone (snapshots expire).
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
   * one caller gets it: the record is removed as it is read. Undefined when
   * the thread has none.
   */
  takePaused(
    /**
     * The sandbox's name in the agent's `sandboxes`.
     */
    name: string,
  ): Promise<string | undefined>;

  /**
   * Records that this run has the sandbox `id` open as `name`, so one a run
   * dies holding is not lost.
   */
  holds?(name: string, id: string): Promise<void>;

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

/**
 * What a thread keeps of one of its agent's sandboxes between runs: the
 * machine its last run paused, its newest snapshot, and where the shell was.
 */
export type ThreadSandboxRecord = {
  paused?: string;

  /**
   * The run that last used the machine left it running. The thread pauses it
   * once nothing has used it for a while.
   */
  warm?: boolean;

  /**
   * When the thread heard the machine was left running.
   */
  warmAt?: number;

  /**
   * The machine a run has open. A run that ends without setting it aside
   * leaves this, and the thread takes the machine back.
   */
  held?: string;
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
        await write("take", name, {
          paused: null,
          warm: null,
          warmAt: null,
          held: paused,
        });
      }

      return paused;
    },

    // The run does not pause the machine: it leaves it running and hands it
    // to the thread, which pauses it once nothing has used it for a while. A
    // run that comes sooner finds it running and resumes nothing.
    pause: async (name, sandbox, epoch = 0) => {
      const suffix = epoch > 0 ? `:g${epoch}` : "";

      await write(`pause${suffix}`, name, {
        paused: sandbox.id,
        warm: true,
        held: null,
      });

      return true;
    },

    // Nothing cleans up after a run that ends without closing its sandbox:
    // the machine idles out on the platform.
    guard: () => {
      return undefined;
    },

    holds: async (name, id) => {
      if (records[name]?.held !== id) {
        await write(`hold:${id}`, name, { held: id });
      }
    },

    // The machine was saved and destroyed: the run holds nothing.
    release: async (name) => {
      if (records[name]?.held !== undefined) {
        await write(`release:${records[name]?.held}`, name, { held: null });
      }
    },

    loadShell: async (name) => {
      return records[name]?.shell;
    },

    saveShell: async (name, place) => {
      await write("shell", name, { shell: place });
    },

    ready: async () => {},
  };
};
