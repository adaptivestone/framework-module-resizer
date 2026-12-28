// The gate lock keys, for a task queue without gatesByTask (e.g. SqsTaskQueue). One with it keeps
// the gate in its own task rows and takes no lock. The Dispatcher takes the lock in the Resizer's
// LockStore when it queues a task and hands its owner and key to the task. The worker holds it while
// the task is in flight, waiting for a retry, and for the cooldown after a dead-letter, and releases
// it once the task completes. No other lock exists: the queue leases each task to one worker at a
// time, and the media store keeps one row per preview identity.
import { createHash } from 'node:crypto';
import { canonicalizeVariants } from './helpers/variants.ts';
import type { MissingPreview } from './types.d.ts';

/**
 * The start of every gate lock key, and the whole key of a task queued without its own `gateKey`.
 * Each part is URI-encoded, so a `:` inside a name or an id cannot make two of them share a key.
 */
export function gateKey(
  resizer: string,
  queue: string,
  mediaId: string,
  pipeline: string,
): string {
  return `resize_gate:${[resizer, queue, mediaId, pipeline].map(encodeURIComponent).join(':')}`;
}

/**
 * The gate lock of one exact canonical payload, including its revisions: while it is held, the same
 * payload is not queued again. Another payload of the same media has a gate of its own.
 */
export function payloadGateKey(
  resizer: string,
  queue: string,
  mediaId: string,
  pipeline: string,
  previews: readonly MissingPreview[],
): string {
  const payload = createHash('sha256')
    .update(JSON.stringify(canonicalizeVariants(previews)))
    .digest('hex');
  return `${gateKey(resizer, queue, mediaId, pipeline)}:${payload}`;
}
