import { getConfig } from "../../../../../config/index.js";

/** The rotation time an INFINITE deployment stores: the one asked for, or the configured default. */
export function resolveRotationTime(rotation_time: number | undefined): number {
  return rotation_time ?? getConfig().default_minutes_before_timeout;
}
