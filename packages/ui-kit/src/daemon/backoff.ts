/** Delay before reconnect attempt `attempt` (0-based): 1s, 2s, 4s, … capped at 10s. */
export function backoffDelay(attempt: number): number {
  return Math.min(10_000, 1000 * 2 ** Math.max(0, attempt));
}
