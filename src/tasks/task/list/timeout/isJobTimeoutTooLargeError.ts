/** How a failed LIST or ASSIGN reports the program's `JobTimeoutTooLarge` (6024). */
const JOB_TIMEOUT_TOO_LARGE_MARKERS = [
  "JobTimeoutTooLarge",
  '"Custom":6024',
  "custom program error: 0x1788",
  "Error Number: 6024",
];

/** Whether the program refused a LIST or ASSIGN because its timeout is above the market's `jobTimeout`. */
export function isJobTimeoutTooLargeError(error: string): boolean {
  return JOB_TIMEOUT_TOO_LARGE_MARKERS.some((marker) => error.includes(marker));
}
