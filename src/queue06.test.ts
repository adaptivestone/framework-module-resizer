import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Consumer } from './consumer.ts';
import type { ClaimedTask, NewTask, TaskQueue } from './contracts/taskQueue.ts';
import { Dispatcher } from './dispatcher.ts';
import { MongoTaskQueue } from './drivers/mongo/taskQueue.ts';
import { clockLocks, PlainTaskQueue } from './testHelpers/fakes.ts';
import { fillTiming } from './timing.ts';

const logger = { info() {}, warn() {}, error() {} };
const body: NewTask = {
  resizer: 'default',
  queue: 'default',
  mediaId: 'm',
  pipeline: 'default',
  previews: [
    {
      profile: 'small',
      sizeKey: '@small',
      format: 'webp',
      recipe: 'small-v1',
      sourceRevision: 'source-1',
      generation: '0:0',
    },
  ],
};
const claimed: ClaimedTask = {
  ...body,
  taskId: 't',
  token: 'lease',
  attempts: 1,
};

test('0.6: a delayed earlier Mongo renewal cannot shorten a later lease', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let expiry = 0;
  const tasks = new MongoTaskQueue({
    model: {
      async findOneAndUpdate(
        _filter: unknown,
        update: { $max: { leaseExpiresAt: Date } },
      ) {
        if (++calls === 1) {
          await gate.promise;
        }
        expiry = Math.max(expiry, update.$max.leaseExpiresAt.getTime());
        return {};
      },
    },
  });
  const first = tasks.renew(claimed, 100);
  now = 1050;
  await tasks.renew(claimed, 100);
  now = 1120;
  gate.resolve();
  await first;
  assert.equal(expiry, 1150);
  assert.ok(expiry > now);
});

test('0.6: a stuck renewal is not overlapped and a lost confirmed lease aborts the handler', {
  timeout: 10_000,
}, async () => {
  const stop = new AbortController();
  let renewals = 0;
  let completions = 0;
  let claims = 0;
  let aborted = false;
  const tasks: TaskQueue = {
    add: async () => ({ status: 'added', taskId: 't' }),
    claim: async () => (++claims === 1 ? claimed : null),
    renew: async () => {
      renewals++;
      return new Promise<boolean>(() => {});
    },
    complete: async () => {
      completions++;
      return true;
    },
    fail: async () => true,
  };
  await new Consumer({
    tasks,
    logger,
    // A lease long enough to start the handler on a busy machine; the renewal comes after half of it.
    timing: fillTiming({ leaseMs: 500, operationTimeoutMs: 10, idlePollMs: 5 }),
    handle: async (_task, { signal }) => {
      signal.addEventListener(
        'abort',
        () => {
          aborted = true;
          stop.abort();
        },
        { once: true },
      );
      await new Promise(() => {});
    },
  }).run('default', stop.signal);
  assert.equal(aborted, true);
  assert.equal(renewals, 1);
  assert.equal(completions, 0);
});

test('0.6: a hung completion times out and the next task is served', {
  timeout: 10_000,
}, async () => {
  const stop = new AbortController();
  let claims = 0;
  let completions = 0;
  let handled = 0;
  let firstSignal: AbortSignal | undefined;
  const tasks: TaskQueue = {
    add: async () => ({ status: 'added', taskId: 't' }),
    claim: async () =>
      ++claims <= 2 ? { ...claimed, taskId: String(claims) } : null,
    renew: async () => true,
    complete: async (_task, opts) => {
      if (++completions === 1) {
        firstSignal = opts?.signal;
        return new Promise<boolean>(() => {});
      }
      stop.abort();
      return true;
    },
    fail: async () => true,
  };
  await new Consumer({
    tasks,
    logger,
    timing: fillTiming({ operationTimeoutMs: 20 }),
    handle: async () => {
      handled++;
    },
  }).run('default', stop.signal);
  assert.equal(handled, 2);
  assert.equal(firstSignal?.aborted, true);
});

test('0.6: dispatch deadlines return an ambiguous outcome and cancel the driver', async () => {
  let signal: AbortSignal | undefined;
  const tasks = new PlainTaskQueue();
  tasks.add = async (_task, opts?: { signal?: AbortSignal }) => {
    signal = opts?.signal;
    return new Promise(() => {});
  };
  const dispatcher = new Dispatcher({
    tasks,
    logger,
    locks: clockLocks(),
    name: 'default',
    coordination: { gateTtlMs: 1000, cooldownMs: 1000 },
    timingOf: () => fillTiming({ enqueueTimeoutMs: 20 }),
  });
  const result = await dispatcher.enqueueConfirmed(body);
  assert.equal(result.accepted.length, 0);
  assert.equal(result.unconfirmed.length, 1);
  assert.equal(signal?.aborted, true);
});

test('0.6: a broker keeps distinct demand while identical payloads remain gated', async () => {
  const tasks = new PlainTaskQueue();
  const dispatcher = new Dispatcher({
    tasks,
    logger,
    locks: clockLocks(),
    name: 'default',
    coordination: { gateTtlMs: 1000, cooldownMs: 1000 },
    timingOf: () => fillTiming({}),
  });
  assert.equal((await dispatcher.enqueueConfirmed(body)).accepted.length, 1);
  assert.equal((await dispatcher.enqueueConfirmed(body)).accepted.length, 0);
  const other = {
    ...body,
    previews: [
      {
        profile: 'large',
        sizeKey: '@large',
        format: 'webp',
        recipe: 'large-v1',
        sourceRevision: 'source-1',
        generation: '0:0',
      },
    ],
  };
  assert.equal((await dispatcher.enqueueConfirmed(other)).accepted.length, 1);
  assert.equal(tasks.rows.length, 2);
  assert.notEqual(tasks.rows[0].task.gateKey, tasks.rows[1].task.gateKey);
  await delay(1);
});
