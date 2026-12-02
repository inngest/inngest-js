import { getAsyncCtxSync } from "../execution/als.ts";

/**
 * Held realtime messages, named by the keys they were held under.
 */
export interface HeldRelease {
  channel: string;
  topic: string;
  keys: string[];
}

const released = new WeakMap<object, HeldRelease[]>();

/**
 * Drops held realtime messages once the executor has saved what this request
 * returns. Internal: the response names them in a header.
 */
export const releaseHeld = (held: HeldRelease): void => {
  const ctx = getAsyncCtxSync()?.execution?.ctx;

  if (!ctx) {
    throw new Error("releaseHeld() was called outside a function run");
  }

  released.set(ctx, [...(released.get(ctx) ?? []), held]);
};

/**
 * What the run of `ctx` asked to release.
 */
export const heldReleases = (ctx: object): HeldRelease[] => {
  return released.get(ctx) ?? [];
};
