// The `queues` map of a config: every queue, by name, all on one driver ('database' or 'sqs').

import type { QueueEntry } from '../contracts/drivers.ts';
import { ResizeConfigError, ResizeError } from '../errors.ts';
import { invalidConfig, isRecord } from '../helpers/checks.ts';
import { validateSqsTiming } from '../helpers/sqsTiming.ts';
import { fillTiming } from '../timing.ts';
import type {
  QueueConfig,
  QueueTimingOptions,
  SqsQueueConfig,
} from '../types.d.ts';

/** The driver names a message offers, as 'a', 'b' or 'c'. */
export const driverChoice = (names: readonly string[]): string => {
  const quoted = names.map((name) => `'${name}'`);
  return quoted.length > 1
    ? `${quoted.slice(0, -1).join(', ')} or ${quoted[quoted.length - 1]}`
    : (quoted[0] ?? 'a registered driver');
};

const QUEUE_DRIVERS = ['database', 'sqs'];

/**
 * The entries of the `queues` map `value`, in the map's order; `where` names the config in
 * messages. No map is no entries, and an entry set to undefined is not defined: the framework's
 * merge keeps the key of an environment file that removes a queue that way. Each entry needs an
 * object with the driver 'database' or 'sqs', the same for every entry; its timing keys fill the
 * defaults.
 */
export function resolveQueueEntries(
  value: unknown,
  where: string,
): QueueEntry[] {
  if (value === undefined) {
    return [];
  }
  if (!isRecord(value)) {
    throw invalidConfig(
      `\`queues\` in ${where} must be an object of queue names, e.g. queues: { default: { driver: 'database' } }`,
    );
  }
  const entries: QueueEntry[] = [];
  for (const [name, entry] of Object.entries(value)) {
    if (entry === undefined) {
      continue;
    }
    if (name.trim().length === 0) {
      throw invalidConfig(
        `\`queues\` in ${where} has a blank queue name — name each queue, e.g. queues: { default: { driver: 'database' } }`,
      );
    }
    if (!isRecord(entry) || !QUEUE_DRIVERS.includes(entry.driver as string)) {
      throw invalidConfig(
        `\`queues.${name}\` in ${where} needs driver ${driverChoice(QUEUE_DRIVERS)}`,
      );
    }
    const section = entry as unknown as QueueConfig;
    entries.push({ name, section, timing: entryTiming(entry, name, where) });
  }
  const [first] = entries;
  const other = entries.find(
    ({ section }) => section.driver !== first.section.driver,
  );
  if (other) {
    throw invalidConfig(
      `\`queues.${first.name}\` (driver '${first.section.driver}') and \`queues.${other.name}\` (driver '${other.section.driver}') in ${where} name two drivers — every queue of a process uses one driver`,
    );
  }
  if (first?.section.driver === 'sqs') {
    checkSqsEntries(entries, where);
  }
  return entries;
}

/**
 * Each SQS entry needs its own non-empty queueUrl, so one SQS queue never carries the tasks of two
 * names (each name's worker would take the other's), and all have one region and one endpoint,
 * since one client serves them.
 */
function checkSqsEntries(entries: readonly QueueEntry[], where: string): void {
  const [first] = entries;
  // A queue URL → the entry that uses it.
  const urls = new Map<string, string>();
  for (const { name, section, timing } of entries) {
    validateSqsTiming(timing, name);
    const sqs = section as Partial<SqsQueueConfig>;
    const url = sqs.queueUrl;
    if (typeof url !== 'string' || url.length === 0) {
      throw invalidConfig(
        `\`queues.${name}.queueUrl\` in ${where} is required for the 'sqs' driver`,
      );
    }
    const other = urls.get(url);
    if (other !== undefined) {
      throw invalidConfig(
        `\`queues.${other}\` and \`queues.${name}\` in ${where} have the same queueUrl ${url} — give each queue name its own SQS queue`,
      );
    }
    urls.set(url, name);
    for (const key of ['region', 'endpoint'] as const) {
      if (sqs[key] !== (first.section as Partial<SqsQueueConfig>)[key]) {
        throw invalidConfig(
          `\`queues.${first.name}\` and \`queues.${name}\` in ${where} have different \`${key}\` values — every SQS queue of a process uses one ${key}: set the same value on each entry`,
        );
      }
    }
  }
}

/** An entry's timing; an invalid one keeps its code and names the entry. */
function entryTiming(
  section: Record<string, unknown>,
  name: string,
  where: string,
): QueueTimingOptions {
  try {
    return fillTiming(section);
  } catch (err) {
    if (ResizeError.isResizeError(err)) {
      throw new ResizeConfigError(
        `resize config: \`queues.${name}\` in ${where}: ${err.message.replace(/^resize queue options: /, '')}`,
        { code: err.code, retryable: err.retryable, cause: err },
      );
    }
    throw err;
  }
}
