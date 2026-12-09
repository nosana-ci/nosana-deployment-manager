import { getConfig } from "../../config/index.js";
import { DeploymentStrategy, type DeploymentDocument } from "../../types/index.js";

const TEN_PERCENT = 0.1;
const MIN_BUFFER_SECONDS = 60;
const MAX_BUFFER_SECONDS = 300;
export const SECONDS_PER_MINUTE = 60;

export type ExtendDeltaDecision =
  | { kind: "extend"; seconds: number }
  | { kind: "already_met" }
  | { kind: "too_early" };

/**
 * Initial on-chain timeout (in seconds) for a LIST / ASSIGN instruction.
 * Always capped at the market's on-chain `jobTimeout`; when the deployment has
 * no timeout (optional mode on INFINITE / SIMPLE-EXTEND), uses the full market
 * timeout so each period runs as long as the market permits.
 */
export function computeListTimeoutSeconds(
  deploymentTimeoutMinutes: number | undefined,
  marketTimeoutSeconds: number
): number {
  if (deploymentTimeoutMinutes == null) return marketTimeoutSeconds;
  return Math.min(deploymentTimeoutMinutes * SECONDS_PER_MINUTE, marketTimeoutSeconds);
}

/**
 * Whether a running job should be scheduled for another EXTEND.
 *   - No deployment timeout: extend forever (until the job dies or rejects).
 *   - SIMPLE-EXTEND: extend forever in chunks even when a timeout is set.
 *   - SIMPLE / SCHEDULED / INFINITE with explicit timeout: extend only while
 *     on-chain `timeout` is still below the configured target.
 */
export function shouldContinueExtending(
  deployment: Pick<DeploymentDocument, "strategy" | "timeout">,
  currentJobTimeoutSeconds: number
): boolean {
  if (deployment.timeout == null) return true;
  if (deployment.strategy === DeploymentStrategy["SIMPLE-EXTEND"]) return true;
  return currentJobTimeoutSeconds < deployment.timeout * SECONDS_PER_MINUTE;
}

/**
 * Pre-expiry lead time (in seconds) before an EXTEND should fire.
 *
 * For INFINITE deployments, expands the buffer to cover `rotation_time` (capped
 * at half the period so short markets still leave time to work before extending),
 * ensuring a rejected extension still leaves a full rotation window with no outage.
 */
export function computeExtendBufferSeconds(
  periodSeconds: number,
  options?: { strategy?: DeploymentStrategy; rotationTimeMinutes?: number }
): number {
  const halfPeriod = Math.max(1, Math.floor(periodSeconds / 2));
  const standard = Math.min(
    Math.max(Math.floor(periodSeconds * TEN_PERCENT), MIN_BUFFER_SECONDS),
    MAX_BUFFER_SECONDS,
    halfPeriod
  );

  if (options?.strategy !== DeploymentStrategy.INFINITE) return standard;

  const rotationMinutes = options.rotationTimeMinutes ?? getConfig().default_minutes_before_timeout;
  const rotationBuffer = Math.min(rotationMinutes * SECONDS_PER_MINUTE, halfPeriod);
  return Math.max(standard, rotationBuffer);
}

/**
 * When the next EXTEND should become due, anchored to on-chain `timeStart + timeout`
 * so the buffer never drifts across periods under the on-chain unworked-time cap.
 */
export function computeExtendDueAt(params: {
  deployment: Pick<DeploymentDocument, "strategy" | "timeout" | "rotation_time">;
  timeStartSeconds: number;
  currentJobTimeoutSeconds: number;
  marketTimeoutSeconds: number;
}): Date {
  const { deployment, timeStartSeconds, currentJobTimeoutSeconds, marketTimeoutSeconds } = params;
  const periodSeconds =
    deployment.timeout != null
      ? Math.min(deployment.timeout * SECONDS_PER_MINUTE, marketTimeoutSeconds, currentJobTimeoutSeconds)
      : Math.min(marketTimeoutSeconds, currentJobTimeoutSeconds);

  const bufferSeconds = computeExtendBufferSeconds(periodSeconds, {
    strategy: deployment.strategy,
    rotationTimeMinutes: deployment.rotation_time,
  });

  const baseSeconds = timeStartSeconds > 0 ? timeStartSeconds : Math.floor(Date.now() / 1000);
  const deadlineSeconds = baseSeconds + currentJobTimeoutSeconds;
  return new Date((deadlineSeconds - bufferSeconds) * 1000);
}

/**
 * Decide how many seconds to pass to `extend` for a running job while staying
 * within the on-chain unworked-time cap (`worked + market.jobTimeout`).
 *
 * Clamping to `worked + marketTimeout - currentTimeout` guarantees the tx will
 * neither revert with `JobTimeoutNotGreater` nor over-reserve credits when
 * `worked` increases between build and confirmation.
 */
export function computeExtendDeltaSeconds(params: {
  deployment: Pick<DeploymentDocument, "strategy" | "timeout">;
  currentJobTimeoutSeconds: number;
  timeStartSeconds: number;
  marketTimeoutSeconds: number;
  nowSeconds?: number;
}): ExtendDeltaDecision {
  const {
    deployment,
    currentJobTimeoutSeconds,
    timeStartSeconds,
    marketTimeoutSeconds,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = params;

  if (!shouldContinueExtending(deployment, currentJobTimeoutSeconds)) {
    return { kind: "already_met" };
  }

  const worked =
    timeStartSeconds > 0
      ? Math.min(Math.max(0, nowSeconds - timeStartSeconds), currentJobTimeoutSeconds)
      : 0;
  const maxAllowedDelta = worked + marketTimeoutSeconds - currentJobTimeoutSeconds;
  if (maxAllowedDelta <= 0) return { kind: "too_early" };

  const desiredDelta = computeDesiredDelta(deployment, currentJobTimeoutSeconds, marketTimeoutSeconds);
  if (desiredDelta <= 0) return { kind: "already_met" };

  return { kind: "extend", seconds: Math.min(desiredDelta, maxAllowedDelta) };
}

/**
 * When a finite-timeout INFINITE job's proactive rotation LIST should become due,
 * anchored to on-chain `timeStart` when known.
 */
export function computeRotationDueAt(
  timeStartSeconds: number,
  timeoutMinutes: number,
  rotationTimeMinutes: number = getConfig().default_minutes_before_timeout
): Date {
  const baseMs = timeStartSeconds > 0 ? timeStartSeconds * 1000 : Date.now();
  return new Date(baseMs + (timeoutMinutes - rotationTimeMinutes) * SECONDS_PER_MINUTE * 1000);
}

function computeDesiredDelta(
  deployment: Pick<DeploymentDocument, "strategy" | "timeout">,
  currentJobTimeoutSeconds: number,
  marketTimeoutSeconds: number
): number {
  if (deployment.timeout == null) return marketTimeoutSeconds;
  if (deployment.strategy === DeploymentStrategy["SIMPLE-EXTEND"]) {
    return Math.min(deployment.timeout * SECONDS_PER_MINUTE, marketTimeoutSeconds);
  }
  return deployment.timeout * SECONDS_PER_MINUTE - currentJobTimeoutSeconds;
}
