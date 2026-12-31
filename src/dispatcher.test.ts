import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  NewTask,
  TaskAddResult,
  TaskQueue,
} from './contracts/taskQueue.ts';
import { Dispatcher, type EnqueueOutcome } from './dispatcher.ts';
import { type MongoLockModel, MongoLockStore } from './drivers/mongo/locks.ts';
import { ResizeSetupError } from './errors.ts';
import { canonicalizeVariants } from './helpers/variants.ts';
import { payloadGateKey } from './lockKeys.ts';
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
  timeout = 10_000,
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

const accepted = (taskId: string): EnqueueOutcome => ({
  status: 'accepted',
  taskId,
});
const unconfirmed = (reason: string, retryable = true): EnqueueOutcome => ({
  status: 'unconfirmed',
  reason,
  retryable,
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

test('new demand is one task with the canonical payload, and every variant asked for is accepted', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  const outcomes = await dispatcher.enqueue(request([large, small, small]));
  assert.equal(tasks.rows.length, 1);
  const { id, task } = tasks.rows[0];
  assert.deepEqual(outcomes, [accepted(id), accepted(id), accepted(id)]);
  assert.deepEqual(task.previews, canonicalizeVariants([small, large]));
});

test('what a queue loads on first use does not spend the time limit of the request', async () => {
  // Like the SQS queue: every call waits for an SDK that is loaded once.
  class SlowStart extends PlainTaskQueue {
    #sdk: Promise<void> | undefined;
    prepare() {
      this.#sdk ??= new Promise((resolve) => setTimeout(resolve, 60));
      return this.#sdk;
    }
    override async add(task: NewTask) {
      await this.prepare();
      return super.add(task);
    }
  }
  const { dispatcher } = fixture(new SlowStart(), clockLocks(), 20);
  assert.deepEqual(await dispatcher.enqueue(request()), [accepted('task-1')]);
});

test('a queue that cannot load what it needs is the reason, and takes no gate lock', async () => {
  const tasks = Object.assign(new PlainTaskQueue(), {
    prepare: async () => {
      throw new ResizeSetupError('no SDK', { code: 'RESIZE_PEER_MISSING' });
    },
  });
  const locks = clockLocks();
  const taken: string[] = [];
  locks.acquire = async (key) => {
    taken.push(key);
    return true;
  };
  const { dispatcher } = fixture(tasks, locks);
  assert.deepEqual(await dispatcher.enqueue(request()), [
    unconfirmed('RESIZE_PEER_MISSING'),
  ]);
  assert.deepEqual([taken, tasks.added], [[], []]);
});

test('identical simultaneous requests to a broker share one task', async () => {
  const tasks = new PlainTaskQueue();
  const { dispatcher } = fixture(tasks);
  const results = await Promise.all(
    Array.from({ length: 1000 }, () => dispatcher.enqueue(request())),
  );
  assert.equal(tasks.added.length, 1);
  assert.deepEqual(results, Array(1000).fill([accepted('task-1')]));
});

test('a pending Mongo task retains the union rather than discarding additional profiles', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueue(request());
  const outcomes = await dispatcher.enqueue(request([small, large]));
  assert.equal(tasks.rows.length, 1);
  const { id } = tasks.rows[0];
  assert.deepEqual(outcomes, [accepted(id), accepted(id)]);
  assert.equal(tasks.rows[0].task.previews.length, 2);
});

test('a current recipe is confirmed beside an older recipe of the same profile in the union', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueue(request());
  const current = {
    ...small,
    recipe: 'small-v2',
    sourceRevision: 'source-2',
    generation: '1:0',
  };
  await dispatcher.enqueue(request([current]));
  assert.deepEqual(await dispatcher.enqueue(request([current])), [
    accepted(tasks.rows[0].id),
  ]);
});

test('a task snapshot finishes before additional demand is claimed with a fresh attempt budget', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueue(request());
  const first = await tasks.claim('default', 1000);
  assert.ok(first);
  await dispatcher.enqueue(request([large]));
  assert.equal(first.previews.length, 1);
  await tasks.complete(first);
  const second = await tasks.claim('default', 1000);
  assert.ok(second);
  assert.equal(second.attempts, 1);
  assert.equal(second.previews.length, 2);
});

for (const [what, held, requested, expected] of [
  [
    'a canonical superset with duplicates',
    [large, small, { ...small }],
    [small],
    [true],
  ],
  [
    'the current recipe beside an older revision',
    [small, { ...small, recipe: 'small-v2', generation: '1:0' }],
    [{ ...small, recipe: 'small-v2', generation: '1:0' }],
    [true],
  ],
  [
    'a held variant beside an absent sibling, in the order asked for',
    [small],
    [large, small],
    [false, true],
  ],
  [
    'another profile with the same preview identity',
    [{ ...small, profile: 'different-profile' }],
    [small],
    [false],
  ],
  [
    'another recipe',
    [{ ...small, recipe: 'unrelated-recipe' }],
    [small],
    [false],
  ],
  ['an empty runnable payload', [], [small], [false]],
] as const) {
  test(`an in-flight add accepts exactly what the active task holds: ${what}`, async () => {
    const tasks = new MemoryTaskQueue();
    tasks.add = async () => ({
      status: 'in-flight',
      taskId: 'active',
      previews: [...held],
    });
    assert.deepEqual(
      await fixture(tasks).dispatcher.enqueue(request([...requested])),
      expected.map((isHeld) =>
        isHeld ? accepted('active') : unconfirmed('RESIZE_TASK_IN_FLIGHT'),
      ),
    );
  });
}

test('an in-flight add without a payload accepts nothing', async () => {
  for (const add of [
    { status: 'in-flight' },
    { status: 'in-flight', taskId: 'active' },
  ] as const) {
    const tasks = new MemoryTaskQueue();
    tasks.add = async () => add;
    assert.deepEqual(await fixture(tasks).dispatcher.enqueue(request()), [
      unconfirmed('RESIZE_TASK_IN_FLIGHT'),
    ]);
  }
});

test('a shared dispatch covers only requests of the same media, pipeline, queue and payload', async () => {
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
  const requests = [
    request(),
    request([large]),
    { ...request(), mediaId: 'm2' },
    { ...request(), pipeline: 'photo' },
    request([small], 'bulk'),
  ];
  const { dispatcher } = fixture(tasks);
  const results = await Promise.all(
    requests.map((req) => dispatcher.enqueue(req)),
  );
  assert.equal(adds, requests.length);
  assert.deepEqual(
    results,
    requests.map((req) => [
      accepted(
        JSON.stringify([
          req.mediaId,
          req.pipeline,
          req.queue,
          canonicalizeVariants(req.previews),
        ]),
      ),
    ]),
  );
});

for (const receipt of [
  { previews: [small] },
  { taskId: ' ', previews: [small] },
  { taskId: 'active', previews: null },
]) {
  test(`an in-flight result without a usable task id accepts nothing: ${JSON.stringify(receipt)}`, async () => {
    const tasks = new MemoryTaskQueue();
    tasks.add = async () => ({ status: 'in-flight', ...receipt }) as never;
    assert.deepEqual(await fixture(tasks).dispatcher.enqueue(request()), [
      unconfirmed('RESIZE_ENQUEUE_UNCONFIRMED', false),
    ]);
  });
}

test('nothing is accepted during the cooldown of a dead task', async () => {
  const tasks = new MemoryTaskQueue();
  const { dispatcher } = fixture(tasks);
  await dispatcher.enqueue(request());
  const task = await tasks.claim('default', 1000);
  assert.ok(task);
  await tasks.fail(task, 'dead', 'bad source', { cooldownMs: 60_000 });
  assert.deepEqual(await dispatcher.enqueue(request([small, large])), [
    unconfirmed('RESIZE_TASK_IN_FLIGHT'),
    unconfirmed('RESIZE_TASK_IN_FLIGHT'),
  ]);
});

test('a broker gates identical payloads for the whole gate time, while a distinct profile is sent immediately', async () => {
  const locks = clockLocks(() => 1000);
  const tasks = new PlainTaskQueue({ timing: { leaseMs: 1000 } });
  const { dispatcher } = fixture(tasks, locks);
  await dispatcher.enqueue(request());
  assert.deepEqual(await dispatcher.enqueue(request()), [
    unconfirmed('RESIZE_ENQUEUE_LOCK_CONTENDED'),
  ]);
  assert.deepEqual(await dispatcher.enqueue(request([large])), [
    accepted('task-2'),
  ]);
  assert.equal(tasks.rows.length, 2);
  const expected = payloadGateKey('default', 'default', 'm1', 'default', [
    small,
  ]);
  assert.equal(tasks.rows[0].task.gateKey, expected);
  assert.deepEqual(locks.entry(expected), {
    owner: tasks.rows[0].task.gateOwner,
    expiresAt: 1000 + 600_000,
  });
});

test('an ambiguous broker send retains a bounded gate and never confirms acceptance', async () => {
  let now = 1000;
  const locks = clockLocks(() => now);
  const tasks = new PlainTaskQueue({ timing: { leaseMs: 1000 } });
  tasks.add = async () => ({ status: 'unconfirmed' });
  const { dispatcher } = fixture(tasks, locks);
  assert.deepEqual(await dispatcher.enqueue(request()), [
    unconfirmed('RESIZE_ENQUEUE_UNCONFIRMED'),
  ]);
  const key = payloadGateKey('default', 'default', 'm1', 'default', [small]);
  assert.equal(locks.entry(key)?.expiresAt, now + 1000);
  assert.deepEqual(await dispatcher.enqueue(request()), [
    unconfirmed('RESIZE_ENQUEUE_LOCK_CONTENDED'),
  ]);
  now += 1001;
  // The lock has lapsed, so the queue is asked again.
  assert.deepEqual(await dispatcher.enqueue(request()), [
    unconfirmed('RESIZE_ENQUEUE_UNCONFIRMED'),
  ]);
});

test('a failure is one log line, and its own code is the reason', async () => {
  const outage = new Error('connection refused');
  const setup = new ResizeSetupError('no package', {
    code: 'RESIZE_PEER_MISSING',
  });
  for (const [where, error, reason] of [
    ['add', outage, 'RESIZE_ENQUEUE_QUEUE_FAILED'],
    ['add', setup, 'RESIZE_PEER_MISSING'],
    ['lock', outage, 'RESIZE_ENQUEUE_LOCK_FAILED'],
    ['lock', setup, 'RESIZE_PEER_MISSING'],
  ] as const) {
    const tasks = new PlainTaskQueue();
    const { dispatcher, errors, locks } = fixture(tasks);
    const fail = async () => {
      throw error;
    };
    if (where === 'add') {
      tasks.add = fail;
    } else if (locks) {
      locks.acquire = fail;
    }
    assert.deepEqual(await dispatcher.enqueue(request()), [
      unconfirmed(reason),
    ]);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /queueing previews of media m1 failed/);
    const logged = errors[0][1] as Error;
    assert.equal(logged === error || logged.cause === error, true);
    assert.match(logged.message, new RegExp(error.message));
  }
});

test('an invalid add result is unconfirmed, logged once, and never treated as a task', async () => {
  const tasks = new MemoryTaskQueue();
  tasks.add = async () => ({ taskId: 'old-driver' }) as never;
  const { dispatcher, errors } = fixture(tasks);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await dispatcher.enqueue(request()), [
      unconfirmed('RESIZE_ENQUEUE_UNCONFIRMED', false),
    ]);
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
  const { dispatcher } = fixture(tasks, undefined, 20);
  assert.deepEqual(await dispatcher.enqueue(request()), [
    unconfirmed('RESIZE_QUEUE_TIMEOUT'),
  ]);
  assert.equal(signal?.aborted, true);
});

test('an answer after the add deadline changes nothing', async () => {
  const tasks = new MemoryTaskQueue();
  const late = Promise.withResolvers<TaskAddResult>();
  tasks.add = async () => late.promise;
  const { dispatcher } = fixture(tasks, undefined, 20);
  const outcomes = await dispatcher.enqueue(request());
  late.resolve({ status: 'in-flight', taskId: 'active', previews: [small] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(outcomes, [unconfirmed('RESIZE_QUEUE_TIMEOUT')]);
});

for (const stage of ['send', 'acquire-response', 'acquire-error'] as const) {
  test(`a timeout during ${stage} shortens the Mongo gate with a fresh signal`, {
    timeout: 10_000,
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
    assert.deepEqual(await dispatcher.enqueue(request()), [
      unconfirmed('RESIZE_QUEUE_TIMEOUT'),
    ]);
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

test('an unknown queue is rejected before reading timing or sending', async () => {
  const tasks = new PlainTaskQueue({ queues: ['bulk'] });
  tasks.getTiming = () => assert.fail('an unserved name has no timing');
  assert.deepEqual(await fixture(tasks).dispatcher.enqueue(request()), [
    unconfirmed('RESIZE_QUEUE_NOT_SERVED', false),
  ]);
  assert.equal(tasks.added.length, 0);
});
