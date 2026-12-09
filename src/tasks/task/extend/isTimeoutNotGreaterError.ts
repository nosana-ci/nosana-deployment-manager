/** How a failed EXTEND reports the program's `JobTimeoutNotGreater` (6009). */
const TIMEOUT_NOT_GREATER_MARKERS = [
  "JobTimeoutNotGreater",
  "should be larger than the current one",
  '"Custom":6009',
  "custom program error: 0x1779",
  "Error Number: 6009",
];

/** Whether the program refused an EXTEND because it would not grow the job's timeout. */
export function isTimeoutNotGreaterError(error: string): boolean {
  return TIMEOUT_NOT_GREATER_MARKERS.some((marker) => error.includes(marker));
}
