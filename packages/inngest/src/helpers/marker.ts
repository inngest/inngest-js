import type { StaleDispatchError } from "../api/api.ts";
import type { DeferredFunction } from "../components/DeferredFunction.ts";
import type { ObjectFunction } from "../components/ObjectFunction.ts";

/**
 * Property name used to stamp SDK-internal metadata onto objects. The tilde
 * prefix signals "internal, don't touch."
 */
export const markerKey = "~inngest" as const;

export type Marker = {
  kind?: "DeferredFunction" | "ObjectFunction" | "StaleDispatchError";
};

function getMarker(value: unknown): Marker | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const m = (value as { [markerKey]?: unknown })[markerKey];
  if (typeof m !== "object" || m === null) {
    return undefined;
  }
  return m as Marker;
}

export function isDeferredFunction(
  value: unknown,
): value is DeferredFunction.Any {
  return getMarker(value)?.kind === "DeferredFunction";
}

export function isObjectFunction(value: unknown): value is ObjectFunction.Any {
  return getMarker(value)?.kind === "ObjectFunction";
}

export function isStaleDispatchError(
  value: unknown,
): value is StaleDispatchError {
  return getMarker(value)?.kind === "StaleDispatchError";
}
