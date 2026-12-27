import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskAddResult, TaskQueue } from './contracts/taskQueue.ts';
import { Dispatcher, noQueueResult } from './dispatcher.ts';
import { type MongoLockModel, MongoLockStore } from './drivers/mongo/locks.ts';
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

for (const { what, held, requested, accepted, codes } of [
  {
    what: 'a canonical superset with duplicates',
    held: [large, small, { ...small }],
    requested: [small],
    accepted: [small],
    codes: [],
  },
  {
    what: 'the current recipe beside an older revision',
    held: [small, { ...small, recipe: 'small-v2', generation: '1:0' }],
    requested: [{ ...small, recipe: 'small-v2', generation: '1:0' }],
    accepted: [{ ...small, recipe: 'small-v2', generation: '1:0' }],
    codes: [],
  },
  {
    what: 'an ambiguous identity and an absent sibling',
    held: [small, { ...small, profile: 'different-profile' }],
    requested: [small, large],
    accepted: [],
    codes: ['RESIZE_ENQUEUE_VARIANT_CONFLICT', 'RESIZE_TASK_IN_FLIGHT'],
  },
  {
    what: 'another profile with the same preview identity',
    held: [{ ...small, profile: 'different-profile' }],
    requested: [small],
    accepted: [],
    codes: ['RESIZE_TASK_IN_FLIGHT'],
  },
  {
    what: 'an empty runnable payload',
    held: [],
    requested: [small],
    accepted: [],
    codes: ['RESIZE_TASK_IN_FLIGHT'],
  },
]) {
  test(`an add snapshot matches findActive confirmation for ${what}`, async () => {
    const results = [];
    for (const inline of [false, true]) {
      const tasks = new MemoryTaskQueue();
      let reads = 0;
      tasks.add = async () => ({
        status: 'in-flight',
        taskId: 'active',
        ...(inline ? { previews: held } : {}),
      });
      tasks.findActive = async () => {
        reads++;
        return [{ taskId: 'active', previews: held }];
      };
      const router = new RoutingTaskQueue({ default: tasks });
      router.findActive = async () =>
        assert.fail('confirmation belongs to the carrier');
      const result = await fixture(router).dispatcher.enqueueConfirmed(
        request(requested),
      );
      assert.deepEqual(result.accepted, canonicalizeVariants(accepted));
      assert.deepEqual(
        result.issues.map(({ code }) => code),
        codes,
      );
      assert.equal(reads, inline ? 0 : 1);
      results.push(result);
    }
    assert.deepEqual(results[1], results[0]);
  });
}

test('inline receipts stay scoped to the entire concurrent request', async () => {
  const tasks = new MemoryTaskQueue();
  let adds = 0;
  tasks.add = async (task) => {
    adds++;
    await new Promise((resolve) => setImmediate(resolve));
    return {
      status: 'in-flight',
      taskId: JSON.stringify([
        task.mediaId,
        task.pipeline,
        task.queue,
        task.previews,
      ]),
      previews: task.previews,
    };
  };
  tasks.findActive = async () => assert.fail('add already confirmed coverage');
  const requests = [
    request(),
    request([large]),
    { ...request(), mediaId: 'm2' },
    { ...request(), pipeline: 'photo' },
    request([small], 'bulk'),
  ];
  const { dispatcher } = fixture(tasks);
  const results = await Promise.all(
    requests.map((req) => dispatcher.enqueueConfirmed(req)),
  );
  assert.equal(adds, requests.length);
  for (let i = 0; i < requests.length; i++) {
    const req = requests[i];
    assert.deepEqual(results[i].accepted, req.previews);
    assert.equal(
      results[i].tasks[0].taskId,
      JSON.stringify([
        req.mediaId,
        req.pipeline,
        req.queue,
        canonicalizeVariants(req.previews),
      ]),
    );
  }
});

for (const receipt of [
  { previews: [small] },
  { taskId: ' ', previews: [small] },
  { taskId: 'active', previews: null },
]) {
  test(`an unusable inline receipt is never positive: ${JSON.stringify(receipt)}`, async () => {
    const tasks = new MemoryTaskQueue();
    tasks.add = async () => ({ status: 'in-flight', ...receipt }) as never;
    tasks.findActive = async () =>
      assert.fail('an invalid result is not a task');
    const result = await fixture(tasks).dispatcher.enqueueConfirmed(request());
    assert.deepEqual(result.accepted, []);
    assert.equal(result.issues[0].code, 'RESIZE_ENQUEUE_UNCONFIRMED');
    assert.equal(result.issues[0].retryable, false);
  });
}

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

test('an inline receipt arriving after the add deadline remains unconfirmed', async () => {
  const tasks = new MemoryTaskQueue();
  const late = Promise.withResolvers<TaskAddResult>();
  tasks.add = async () => late.promise;
  tasks.findActive = async () =>
    assert.fail('a timed-out add has no confirmed receipt');
  const result = await fixture(
    tasks,
    undefined,
    20,
  ).dispatcher.enqueueConfirmed(request());
  late.resolve({ status: 'in-flight', taskId: 'active', previews: [small] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(result.accepted, []);
  assert.equal(result.issues[0].causeCode, 'RESIZE_QUEUE_TIMEOUT');
});

for (const stage of ['send', 'acquire-response', 'acquire-error'] as const) {
  test(`a timeout during ${stage} shortens the Mongo gate with a fresh signal`, {
    timeout: 2_000,
  }, async () => {
    const recovered = Promise.withResolvers<void>();
    let originalSignal: AbortSignal | undefined;
    let recoverySignal: AbortSignal | undefined;
    let acquired: { owner: string; expiredAt: Date } | undefined;
    let expiresAt: Date | undefined;
    let addCalls = 0;
    const model: MongoLockModel = {
      async findOneAndUpdate(_filter, update, opts) {
        originalSignal = opts.signal;
        acquired = (update as { $set: typeof acquired }).$set;
        expiresAt = acquired?.expiredAt;
        if (stage !== 'send') {
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          if (stage === 'acquire-error') {
            opts.signal?.throwIfAborted();
          }
        }
        return acquired;
      },
      async updateOne(filter, update, opts) {
        opts?.signal?.throwIfAborted();
        recoverySignal = opts?.signal;
        assert.equal((filter as { owner: string }).owner, acquired?.owner);
        expiresAt = (update as { $set: { expiredAt: Date } }).$set.expiredAt;
        recovered.resolve();
        return { matchedCount: 1 };
      },
      async deleteOne() {
        assert.fail('an unknown send outcome must keep the gate');
      },
    };
    const tasks: TaskQueue = new PlainTaskQueue();
    tasks.add = async (_task, opts) => {
      addCalls++;
      assert.equal(opts?.signal, originalSignal);
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          'abort',
          () => reject(opts.signal?.reason),
          { once: true },
        );
      });
    };
    const dispatcher = new Dispatcher({
      tasks,
      locks: new MongoLockStore({ model }),
      name: 'default',
      coordination: { gateTtlMs: 600_000, cooldownMs: 600_000 },
      timingOf: () => fillTiming({ leaseMs: 60_000, enqueueTimeoutMs: 20 }),
      logger: { info() {}, warn() {}, error() {} },
    });
    const result = await dispatcher.enqueueConfirmed(request());
    assert.equal(result.issues[0].causeCode, 'RESIZE_QUEUE_TIMEOUT');
    assert.deepEqual(result.accepted, []);
    await recovered.promise;
    assert.equal(originalSignal?.aborted, true);
    assert.ok(recoverySignal);
    assert.notEqual(recoverySignal, originalSignal);
    assert.equal(recoverySignal.aborted, false);
    assert.ok(expiresAt && expiresAt.getTime() > Date.now() + 59_000);
    assert.ok(expiresAt && expiresAt.getTime() <= Date.now() + 60_000);
    assert.equal(addCalls, stage === 'send' ? 1 : 0);
  });
}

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
