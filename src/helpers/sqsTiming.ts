import { ResizeConfigError } from '../errors.ts';
import type { QueueTimingOptions } from '../types.d.ts';

// SQS accepts at most 12 hours of visibility in one request.
export const SQS_MAX_VISIBILITY_MS = 43_200_000;

function tooLong(field: string): ResizeConfigError {
  return new ResizeConfigError(
    `resize SQS: ${field} must be at most ${SQS_MAX_VISIBILITY_MS} ms (the SQS visibility limit)`,
    { code: 'RESIZE_CONFIG_QUEUE_INVALID' },
  );
}

/** Check the values that the SQS driver sends as visibility timeouts. */
export function validateSqsTiming(
  timing: Partial<QueueTimingOptions>,
  name: string,
): void {
  if (timing.leaseMs !== undefined && timing.leaseMs > SQS_MAX_VISIBILITY_MS) {
    throw tooLong(`queue '${name}' leaseMs`);
  }
  if (
    timing.retryBackoffMs?.max !== undefined &&
    timing.retryBackoffMs.max > SQS_MAX_VISIBILITY_MS
  ) {
    throw tooLong(`queue '${name}' retryBackoffMs.max`);
  }
}

/** Convert without silently shortening an unsupported duration. */
export function sqsVisibilitySeconds(ms: number, field: string): number {
  if (!Number.isFinite(ms) || ms > SQS_MAX_VISIBILITY_MS) {
    throw tooLong(field);
  }
  return Math.max(0, Math.ceil(ms / 1000));
}
