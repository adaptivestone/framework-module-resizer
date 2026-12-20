import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskQueue } from './contracts/taskQueue.ts';
import { Dispatcher, noQueueResult } from './dispatcher.ts';
import { ResizeSetupError } from './errors.ts';
import { canonicalizeVariants } from './helpers/variants.ts';
import { payloadGateKey } from './lockKeys.ts';
import { RoutingTaskQueue } from './routing.ts';
import {
  clockLocks,
  MemoryTaskQueue,
  PlainTaskQueue,
} from './testHelpers/fakes.ts';
import { fillTiming } from './timing.ts';
import type { MissingPreview } from './types.d.ts';

const small: MissingPreview = {
  profile: 'small',
  sizeKey: '@small',
  format: 'webp',
  recipe: 'small-v1',
  sourceRevision: 'source-1',
  generation: '0:0',
};
const large: MissingPreview = {
  ...small,
  profile: 'large',
  sizeKey: '@large',
  recipe: 'large-v1',
};
const request = (previews: MissingPreview[] = [small], queue = 'default') => ({
  mediaId: 'm1',
  pipeline: 'default',
  queue,
  previews,
});
function fixture(
  tasks: TaskQueue = new MemoryTaskQueue(),
  locks: ReturnType<typeof clockLocks> | undefined = clockLocks(),
  timeout = 250,
) {
  const errors: unknown[][] = [];
  const warnings: unknown[][] = [];
  const dispatcher = new Dispatcher({
    tasks,
    locks,
    name: 'default',
    coordination: { gateTtlMs: 600_000, cooldownMs: 1000 },
    timingOf: (queue) =>
      fillTiming({ ...tasks.getTiming?.(queue), enqueueTimeoutMs: timeout }),
    logger: {
      info() {},
      warn: (...args) => {
        warnings.push(args);
      },
      error: (...args) => {
        errors.push(args);
      },
    },
  });
  return { dispatcher, locks, errors, warnings };
}

test('no queue reports every canonical demand as unconfirmed', () => {
  const result = noQueueResult([large, small, small]);
  assert.deepEqual(result.accepted, []);
  assert.deepEqual(result.unconfirmed, canonicalizeVariants([small, large]));
  assert.equal(result.issues[0].code, 'RESIZE_ENQUEUE_NO_QUEUE');
  assert.equal(result.issues[0].retryable, false);
});

test('canonical transport preserves all revision metadata while ignoring property order', () => {
  const reordered = {
    generation: small.generation,
    sourceRevision: small.sourceRevision,
    recipe: small.recipe,
    format: small.format,
    sizeKey: small.sizeKey,
    profile: small.profile,
  };
  assert.deepEqual(canonicalizeVariants([small, reordered]), [small]);
});

test('new demand is confirmed by a durable receipt containing the canonical payload', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  const result = await dispatcher.enqueueConfirmed(
    request([large, small, small]),
  );
  assert.deepEqual(result.accepted, canonicalizeVariants([small, large]));
  assert.deepEqual(result.unconfirmed, []);
  assert.equal(result.tasks.length, 1);
  assert.deepEqual(result.tasks[0].previews, result.accepted);
  assert.deepEqual(tasks.rows[0].task.previews, result.accepted);
});

test('identical simultaneous broker commands share the positive receipt without querying tasks', async () => {
  const tasks = new PlainTaskQueue();
  const { dispatcher } = fixture(tasks);
  const results = await Promise.all(
    Array.from({ length: 1000 }, () => dispatcher.enqueueConfirmed(request())),
  );
  assert.equal(tasks.added.length, 1);
  assert.ok(
    results.every(
      (result) =>
        result.accepted.length === 1 && result.tasks[0].taskId === 'task-1',
    ),
  );
});

test('a pending Mongo task retains the union rather than discarding additional profiles', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueueConfirmed(request());
  const result = await dispatcher.enqueueConfirmed(request([small, large]));
  assert.deepEqual(result.accepted, canonicalizeVariants([small, large]));
  assert.equal(tasks.rows.length, 1);
  assert.equal(tasks.rows[0].task.previews.length, 2);
});

test('a current recipe is confirmed beside an older recipe of the same profile in the union', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueueConfirmed(request());
  const current = {
    ...small,
    recipe: 'small-v2',
    sourceRevision: 'source-2',
    generation: '1:0',
  };
  await dispatcher.enqueueConfirmed(request([current]));
  const repeated = await dispatcher.enqueueConfirmed(request([current]));
  assert.deepEqual(repeated.accepted, [current]);
  assert.deepEqual(repeated.issues, []);
});

test('a task snapshot finishes before additional demand is claimed with a fresh attempt budget', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueueConfirmed(request());
  const first = await tasks.claim('default', 1000);
  assert.ok(first);
  await dispatcher.enqueueConfirmed(request([large]));
  assert.equal(first.previews.length, 1);
  await tasks.complete(first);
  const second = await tasks.claim('default', 1000);
  assert.ok(second);
  assert.equal(second.attempts, 1);
  assert.equal(second.previews.length, 2);
});

test('identical retained demand is confirmed by findActive on its actual route', async () => {
  const tasks = new MemoryTaskQueue();
  let queried = 0;
  const findActive = tasks.findActive.bind(tasks);
  tasks.findActive = async (query) => {
    queried++;
    return findActive(query);
  };
  const router = new RoutingTaskQueue({ default: tasks });
  router.findActive = async () =>
    assert.fail('a carrier query must not go through the router');
  const { dispatcher } = fixture(router);
  await dispatcher.enqueueConfirmed(request());
  const result = await dispatcher.enqueueConfirmed(request());
  assert.equal(queried, 1);
  assert.deepEqual(result.accepted, [small]);
});

test('ambiguous payloads within a requested profile are refused without queue I/O', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  const result = await dispatcher.enqueueConfirmed(
    request([small, { ...small, recipe: 'unrelated-recipe' }]),
  );
  assert.deepEqual(result.accepted, []);
  assert.equal(result.issues[0].code, 'RESIZE_ENQUEUE_VARIANT_CONFLICT');
  assert.equal(result.issues[0].retryable, false);
  assert.equal(tasks.added.length, 0);
});

test('a receipt for another recipe never confirms the requested current recipe', async () => {
  const tasks = new MemoryTaskQueue();
  tasks.add = async () => ({ status: 'in-flight', taskId: 'active' });
  tasks.findActive = async () => [
    { taskId: 'active', previews: [{ ...small, recipe: 'unrelated-recipe' }] },
  ];
  const result = await fixture(tasks).dispatcher.enqueueConfirmed(request());
  assert.deepEqual(result.accepted, []);
  assert.equal(result.issues[0].code, 'RESIZE_TASK_IN_FLIGHT');
});

test('a dead-letter cooldown has no positive coverage receipt', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueueConfirmed(request());
  const task = await tasks.claim('default', 1000);
  assert.ok(task);
  await tasks.fail(task, 'dead', 'bad source', { cooldownMs: 60_000 });
  const result = await dispatcher.enqueueConfirmed(request([small, large]));
  assert.deepEqual(result.accepted, []);
  assert.equal(result.unconfirmed.length, 2);
  assert.equal(result.issues[0].code, 'RESIZE_TASK_IN_FLIGHT');
});

test('a broker gates identical payloads while a distinct profile is sent immediately', async () => {
  const tasks = new PlainTaskQueue();
  const { dispatcher, locks } = fixture(tasks);
  await dispatcher.enqueueConfirmed(request());
  const repeated = await dispatcher.enqueueConfirmed(request());
  assert.equal(repeated.issues[0].code, 'RESIZE_ENQUEUE_LOCK_CONTENDED');
  assert.deepEqual(
    (await dispatcher.enqueueConfirmed(request([large]))).accepted,
    [large],
  );
  assert.equal(tasks.rows.length, 2);
  const expected = payloadGateKey('default', 'default', 'm1', 'default', [
    small,
  ]);
  assert.equal(tasks.rows[0].task.gateKey, expected);
  assert.equal(locks?.entry(expected)?.owner, tasks.rows[0].task.gateOwner);
});

test('an ambiguous broker send retains a bounded gate and never confirms acceptance', async () => {
  let now = 1000;
  const locks = clockLocks(() => now);
  const tasks = new PlainTaskQueue({ timing: { leaseMs: 1000 } });
  tasks.add = async () => ({ status: 'unconfirmed' });
  const { dispatcher } = fixture(tasks, locks);
  const result = await dispatcher.enqueueConfirmed(request());
  assert.equal(result.accepted.length, 0);
  assert.equal(result.issues[0].code, 'RESIZE_ENQUEUE_UNCONFIRMED');
  const key = payloadGateKey('default', 'default', 'm1', 'default', [small]);
  assert.equal(locks.entry(key)?.expiresAt, now + 1000);
  now += 1001;
  assert.equal(
    (await dispatcher.enqueueConfirmed(request())).accepted.length,
    0,
  );
});

test('a non-retryable queue refusal carries its cause without confirming demand', async () => {
  const tasks = new MemoryTaskQueue();
  tasks.add = async () => ({
    status: 'unconfirmed',
    retryable: false,
    causeCode: 'RESIZE_MONGO_MODEL_OUTDATED',
  });
  const result = await fixture(tasks).dispatcher.enqueueConfirmed(request());
  assert.equal(result.issues[0].retryable, false);
  assert.equal(result.issues[0].causeCode, 'RESIZE_MONGO_MODEL_OUTDATED');
  assert.deepEqual(result.accepted, []);
});

test('an invalid add result is unconfirmed, logged once, and never treated as a task', async () => {
  const tasks = new MemoryTaskQueue();
  tasks.add = async () => ({ taskId: 'old-driver' }) as never;
  const { dispatcher, errors } = fixture(tasks);
  for (let i = 0; i < 2; i++) {
    const result = await dispatcher.enqueueConfirmed(request());
    assert.equal(result.accepted.length, 0);
    assert.equal(result.issues[0].retryable, false);
  }
  assert.equal(errors.length, 1);
});

test('an add timeout cancels I/O and reports an unknown mutation outcome', async () => {
  const tasks = new MemoryTaskQueue();
  let signal: AbortSignal | undefined;
  tasks.add = async (_task, opts?: { signal?: AbortSignal }) => {
    signal = opts?.signal;
    return new Promise(() => {});
  };
  const result = await fixture(
    tasks,
    undefined,
    20,
  ).dispatcher.enqueueConfirmed(request());
  assert.deepEqual(result.accepted, []);
  assert.equal(result.issues[0].causeCode, 'RESIZE_QUEUE_TIMEOUT');
  assert.equal(result.issues[0].retryable, true);
  assert.equal(signal?.aborted, true);
});

test('an active-task confirmation failure is reported for every requested profile', async () => {
  const tasks = new MemoryTaskQueue();
  tasks.add = async () => ({ status: 'in-flight', taskId: 'active' });
  tasks.findActive = async () => {
    throw new Error('offline');
  };
  const result = await fixture(tasks).dispatcher.enqueueConfirmed(
    request([small, large]),
  );
  assert.equal(result.unconfirmed.length, 2);
  assert.equal(result.issues[0].code, 'RESIZE_ENQUEUE_CONFIRM_FAILED');
});

test('a broker without a lock store is a setup refusal', async () => {
  const tasks = new PlainTaskQueue();
  const without = new Dispatcher({
    tasks,
    locks: undefined,
    name: 'default',
    coordination: { gateTtlMs: 1000, cooldownMs: 1000 },
    timingOf: () => fillTiming({}),
    logger: { info() {}, warn() {}, error() {} },
  });
  const refused = await without.enqueueConfirmed(request([large]));
  assert.equal(refused.issues[0].causeCode, 'RESIZE_LOCKS_REQUIRED');
  assert.equal(refused.issues[0].retryable, false);
});

test('routing failures retain their retryable module cause and do no broker I/O', async () => {
  const tasks = new RoutingTaskQueue({
    bulk: async () => {
      throw new ResizeSetupError('missing peer', {
        code: 'RESIZE_PEER_MISSING',
        retryable: false,
      });
    },
  });
  const result = await fixture(tasks).dispatcher.enqueueConfirmed(
    request([small], 'bulk'),
  );
  assert.equal(result.issues[0].causeCode, 'RESIZE_PEER_MISSING');
  assert.equal(result.issues[0].retryable, false);
});

test('an unknown queue is rejected before reading timing or sending', async () => {
  const tasks = new PlainTaskQueue({ queues: ['bulk'] });
  tasks.getTiming = () => assert.fail('an unserved name has no timing');
  const result = await fixture(tasks).dispatcher.enqueueConfirmed(request());
  assert.equal(result.issues[0].code, 'RESIZE_QUEUE_NOT_SERVED');
  assert.equal(tasks.added.length, 0);
});
