import { computeListTimeoutSeconds } from "../../../utils/timeoutBounds.js";

/**
 * The timeout a LIST posts into a market: the one frozen on an earlier attempt
 * while it still fits the market's `jobTimeout`, otherwise the deployment's
 * timeout clamped to it. The program refuses a LIST above the market's
 * `jobTimeout`, so a frozen timeout the market has since been lowered below
 * could never land.
 */
export function fitListTimeout(
  frozenSeconds: number | undefined,
  deploymentTimeoutMinutes: number | undefined,
  marketTimeoutSeconds: number
): number {
  if (frozenSeconds != null && frozenSeconds <= marketTimeoutSeconds) return frozenSeconds;
  return computeListTimeoutSeconds(deploymentTimeoutMinutes, marketTimeoutSeconds);
}
