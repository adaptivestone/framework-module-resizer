import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { defaultQueueOptions } from '../config/resize.ts';
import { ResizeConfigError } from '../errors.ts';
import { resolveQueueEntries } from './queues.ts';

const WHERE = 'src/config/resize.ts (or its resize.<NODE_ENV>.ts override)';

const configError =
  (code: string, ...parts: Array<string | RegExp>) =>
  (err: unknown) =>
    err instanceof ResizeConfigError &&
    err.code === code &&
    parts.every((part) =>
      typeof part === 'string'
        ? err.message.includes(part)
        : part.test(err.message),
    );

describe('resolveQueueEntries', () => {
  test('no map is no entries; the entries come back in the map order, each with its section', () => {
    assert.deepEqual(resolveQueueEntries(undefined, WHERE), []);
    const bulk = { driver: 'database', maxAttempts: 2 };
    const entries = resolveQueueEntries(
      { default: { driver: 'database' }, bulk },
      WHERE,
    );
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ['default', 'bulk'],
    );
    assert.strictEqual(entries[1].section, bulk);
  });

  test('a map that is not an object is RESIZE_CONFIG_INVALID', () => {
    for (const queues of [[{ driver: 'database' }], 'database', null]) {
      assert.throws(
        () => resolveQueueEntries(queues, WHERE),
        configError(
          'RESIZE_CONFIG_INVALID',
          `resize config: \`queues\` in ${WHERE} must be an object of queue names`,
        ),
        JSON.stringify(queues),
      );
    }
  });

  test('an entry set to undefined is not defined', () => {
    // An environment file removes an entry that way: the framework's merge keeps the key.
    assert.deepEqual(
      resolveQueueEntries(
        { default: { driver: 'database' }, bulk: undefined },
        WHERE,
      ).map((entry) => entry.name),
      ['default'],
    );
  });

  test('a blank queue name is RESIZE_CONFIG_INVALID', () => {
    assert.throws(
      () => resolveQueueEntries({ ' ': { driver: 'database' } }, WHERE),
      configError(
        'RESIZE_CONFIG_INVALID',
        `\`queues\` in ${WHERE} has a blank queue name`,
      ),
    );
  });

  test("an entry needs an object with driver 'database' or 'sqs'", () => {
    const noDriver = `resize config: \`queues.bulk\` in ${WHERE} needs driver 'database' or 'sqs'`;
    for (const entry of [
      {},
      { driver: '' },
      { driver: ' ' },
      { driver: 1 },
      { driver: 'redis' },
      // A name inherited from Object.prototype is not a driver.
      { driver: 'toString' },
      'database',
      null,
    ]) {
      assert.throws(
        () => resolveQueueEntries({ bulk: entry }, WHERE),
        configError('RESIZE_CONFIG_INVALID', noDriver),
        JSON.stringify(entry),
      );
    }
  });

  test('two drivers in one map are RESIZE_CONFIG_INVALID, naming both entries', () => {
    assert.throws(
      () =>
        resolveQueueEntries(
          {
            default: { driver: 'database' },
            thumbs: { driver: 'database' },
            bulk: { driver: 'sqs', queueUrl: 'https://sqs.example/bulk' },
          },
          WHERE,
        ),
      (err: unknown) =>
        err instanceof ResizeConfigError &&
        err.code === 'RESIZE_CONFIG_INVALID' &&
        err.message ===
          `resize config: \`queues.default\` (driver 'database') and \`queues.bulk\` (driver 'sqs') in ${WHERE} name two drivers — every queue of a process uses one driver`,
    );
    // An entry set to undefined is not counted.
    assert.equal(
      resolveQueueEntries(
        { default: { driver: 'database' }, bulk: undefined },
        WHERE,
      ).length,
      1,
    );
  });

  test("each entry's timing fills the defaults and names the entry when invalid", () => {
    const [entry] = resolveQueueEntries(
      { default: { driver: 'database', maxAttempts: 3 } },
      WHERE,
    );
    assert.deepEqual(entry.timing, { ...defaultQueueOptions, maxAttempts: 3 });
    let error: unknown;
    try {
      resolveQueueEntries(
        {
          default: { driver: 'database' },
          bulk: { driver: 'database', leaseMs: 0 },
        },
        WHERE,
      );
    } catch (err) {
      error = err;
    }
    assert.ok(
      configError(
        'RESIZE_CONFIG_QUEUE_LEASE_INVALID',
        `resize config: \`queues.bulk\` in ${WHERE}: leaseMs must be a positive safe integer`,
      )(error),
      String(error),
    );
    const cause = (error as Error).cause;
    assert.ok(
      cause instanceof ResizeConfigError &&
        cause.code === 'RESIZE_CONFIG_QUEUE_LEASE_INVALID',
    );
    assert.throws(
      () =>
        resolveQueueEntries(
          { slow: { driver: 'database', maxAttempts: 0 } },
          WHERE,
        ),
      configError('RESIZE_CONFIG_QUEUE_INVALID', /queues\.slow/),
    );
  });

  test('an entry whose taskTimeoutMs a timer cannot wait for is refused, naming the entry', () => {
    assert.throws(
      () =>
        resolveQueueEntries(
          { slow: { driver: 'database', taskTimeoutMs: 3_000_000_000 } },
          WHERE,
        ),
      configError(
        'RESIZE_CONFIG_QUEUE_INVALID',
        /queues\.slow/,
        'taskTimeoutMs must be at most 2147483647',
      ),
    );
  });
});

describe('the SQS entries of resolveQueueEntries', () => {
  const sqs = (over: Record<string, unknown>) => ({
    driver: 'sqs',
    queueUrl: 'https://sqs.example/bulk',
    ...over,
  });

  test('SQS entries reject visibility durations above the service limit', () => {
    for (const timing of [
      { leaseMs: 43_200_001 },
      { retryBackoffMs: { base: 1000, max: 43_200_001 } },
    ]) {
      assert.throws(
        () => resolveQueueEntries({ bulk: sqs(timing) }, WHERE),
        configError(
          'RESIZE_CONFIG_QUEUE_INVALID',
          "queue 'bulk'",
          'SQS visibility limit',
        ),
      );
    }
    assert.doesNotThrow(() =>
      resolveQueueEntries(
        { bulk: { driver: 'database', leaseMs: 43_200_001 } },
        WHERE,
      ),
    );
  });

  const refused = (queues: Record<string, unknown>, message: string) =>
    assert.throws(
      () => resolveQueueEntries(queues, WHERE),
      (err: unknown) =>
        err instanceof ResizeConfigError &&
        err.code === 'RESIZE_CONFIG_INVALID' &&
        err.message === `resize config: ${message}`,
    );

  test('each SQS entry needs its own non-empty queueUrl', () => {
    for (const queueUrl of [undefined, '']) {
      refused(
        { bulk: sqs({ queueUrl }) },
        `\`queues.bulk.queueUrl\` in ${WHERE} is required for the 'sqs' driver`,
      );
    }
    refused(
      { default: sqs({}), bulk: sqs({}) },
      `\`queues.default\` and \`queues.bulk\` in ${WHERE} have the same queueUrl https://sqs.example/bulk — give each queue name its own SQS queue`,
    );
  });

  test('all SQS entries have one region and one endpoint', () => {
    for (const [key, a, b] of [
      ['region', 'eu-west-1', 'us-east-1'],
      ['region', undefined, 'us-east-1'],
      ['endpoint', 'http://localhost:4566', undefined],
    ] as const) {
      refused(
        {
          default: sqs({ queueUrl: 'u1', [key]: a }),
          bulk: sqs({ queueUrl: 'u2', [key]: b }),
        },
        `\`queues.default\` and \`queues.bulk\` in ${WHERE} have different \`${key}\` values — every SQS queue of a process uses one ${key}: set the same value on each entry`,
      );
    }
  });

  test('SQS entries keep their own URL, dead-letter queue, long poll and timing', () => {
    const region = 'eu-west-1';
    const bulk = sqs({
      region,
      deadLetterQueueUrl: 'https://sqs.example/dead',
      waitTimeSeconds: 20,
      maxAttempts: 3,
    });
    const entries = resolveQueueEntries(
      { default: sqs({ queueUrl: 'u1', region }), bulk },
      WHERE,
    );
    assert.strictEqual(entries[1].section, bulk);
    assert.equal(entries[1].timing.maxAttempts, 3);
  });
});
