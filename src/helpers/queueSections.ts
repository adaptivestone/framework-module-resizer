// The checks of the 'sqs' entries of `queues`. They run whether or not the SQS SDK is installed,
// so they live apart from the driver module, which needs it.
import type { QueueEntry } from '../contracts/drivers.ts';
import type { SqsQueueConfig } from '../types.d.ts';
import { invalidConfig } from './checks.ts';
import { validateSqsTiming } from './sqsTiming.ts';

/**
 * Check the SQS entries: each needs its own non-empty queueUrl, so one SQS queue never carries the
 * tasks of two names (each name's worker would take the other's), and all have one region and one
 * endpoint, since one client serves them.
 */
export function validateSqsEntries(
  entries: readonly QueueEntry[],
  ctx: { where: string },
): void {
  const first = entries[0];
  // A queue URL → the entry that uses it.
  const urls = new Map<string, string>();
  for (const { name, section, timing } of entries) {
    validateSqsTiming(timing, name);
    const sqs = section as Partial<SqsQueueConfig>;
    const url = sqs.queueUrl;
    if (typeof url !== 'string' || url.length === 0) {
      throw invalidConfig(
        `\`queues.${name}.queueUrl\` in ${ctx.where} is required for the 'sqs' driver`,
      );
    }
    const other = urls.get(url);
    if (other !== undefined) {
      throw invalidConfig(
        `\`queues.${other}\` and \`queues.${name}\` in ${ctx.where} have the same queueUrl ${url} — give each queue name its own SQS queue`,
      );
    }
    urls.set(url, name);
    for (const key of ['region', 'endpoint'] as const) {
      if (sqs[key] !== (first.section as Partial<SqsQueueConfig>)[key]) {
        throw invalidConfig(
          `\`queues.${first.name}\` and \`queues.${name}\` in ${ctx.where} have different \`${key}\` values — every SQS queue of a process uses one ${key}: set the same value on each entry`,
        );
      }
    }
  }
}
