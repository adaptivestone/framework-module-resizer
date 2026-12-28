// The worker loop (Consumer) against the in-memory TaskQueue: the same lifecycle every backend
// gets — completion, retry with backoff, dead-lettering, non-retryable errors, crash loops,
// timeouts, lost leases, graceful shutdown and resilient claiming — plus the gate lock it holds on
// a queue without gatesByTask, the dead-letter cooldown it passes to a queue with it, what it logs
// when a task fails, a host logger that throws, and a task observer that never settles. How a value
// is turned into log text is src/helpers/log.test.ts.
import assert from 'node:assert/strict';
import { describe, type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { format } from 'node:util';
import {
  backoffMs,
  type ConsumerDeps,
  claimRetryDelayMs,
  gateDeadlineIn,
  untilDeadline,
} from './consumer.ts';
import type { LockStore } from './contracts/locks.ts';
import type { LeasedTask, NewTask, TaskEvent } from './contracts/taskQueue.ts';
import {
  ResizeError,
  ResizeGenerateError,
  ResizeMediaError,
  ResizeNoOriginalError,
} from './errors.ts';
import { MAX_TIMER_MS } from './helpers/sleep.ts';
import { gateKey } from './lockKeys.ts';
import { consume } from './testHelpers/consume.ts';
import {
  type ClockLocks,
  clockLocks,
  MemoryTaskQueue,
  PlainTaskQueue,
  ReleasingTaskQueue,
  recordingMetrics,
} from './testHelpers/fakes.ts';
import { timingOf } from './timing.ts';

type Handle = ConsumerDeps['handle'];
type HandleOpts = Parameters<Handle>[1];
type AnyQueue = MemoryTaskQueue | PlainTaskQueue;

const newTask = (over: Partial<NewTask> = {}): NewTask => ({
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'default',
  previews: [
    {
      profile: 'thumb',
      sizeKey: '@thumb',
      format: 'webp',
      recipe: 'thumb-v1',
      sourceRevision: 'source-1',
      generation: '0:0',
    },
  ],
  ...over,
});

// The lease is longer than a run may take (15 s): only a test that needs one to end, or a heartbeat,
// gives it a short one, so in the others no task loses its lease, nor is delivered again after it.
const fastTiming = {
  leaseMs: 30_000,
  idlePollMs: 5,
  taskTimeoutMs: 2000,
  retryBackoffMs: { base: 10, max: 40 },
  maxAttempts: 3,
};
// A backoff no test waits for: a retried task stays pending.
const longBackoff = { retryBackoffMs: { base: 60_000, max: 60_000 } };

/** A queue with fastTiming (`timing` over it) and one task of media m1 (`task` over it). */
async function queued<Q extends AnyQueue>(
  Queue: new (opts: { timing: object }) => Q,
  timing: object = {},
  task: Partial<NewTask> = {},
): Promise<Q> {
  const tasks = new Queue({ timing: { ...fastTiming, ...timing } });
  await tasks.add(newTask(task));
  return tasks;
}

const never = () => new Promise<never>(() => {});
const rejects = (error: unknown) => async () => {
  throw error;
};
const final = (message = 'unusable source') =>
  new ResizeMediaError(message, { code: 'RESIZE_ANY', retryable: false });

/** A handler that runs until its signal aborts, and then resolves, or rejects with `error`. */
const untilAborted =
  (error?: unknown): Handle =>
  (_task, { signal }) =>
    new Promise<void>((resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => (error === undefined ? resolve() : reject(error)),
        { once: true },
      );
    });

// Like the worker on SIGTERM: the task signal aborts, the current variant ends, the remaining ones
// are skipped, and the handler rejects as incomplete.
const stoppedByShutdown = untilAborted(
  new ResizeGenerateError({
    mediaId: 'm1',
    failed: 1,
    requested: 1,
    code: 'RESIZE_WORKER_INCOMPLETE',
  }),
);

/** What a run of the loop did. `calls`: every logger call; the lines are their first arguments. */
interface Seen {
  started: number; // handler calls
  events: { event: TaskEvent; task: LeasedTask; error?: unknown }[];
  infos: string[];
  warns: string[];
  errors: string[];
  calls: { info: unknown[][]; warn: unknown[][]; error: unknown[][] };
  tookMs: number; // from the stop to the return
}

const eventNames = (seen: Seen) => seen.events.map(({ event }) => event);

/**
 * Run the loop until `ready` (15 s at most), then stop it and wait for it to return. `opts` go to
 * the Consumer, an `onEvent` or `logger` in place of the recording ones; `opts.stop` lets a test
 * stop the loop itself. Once `ready` holds the loop starts no other delivery: `ready` is checked
 * every few ms, and under load that check can come after a 400 ms lease has run out, when the queue
 * would hand the task out again.
 */
async function run(
  tasks: AnyQueue,
  handle: Handle,
  ready: (seen: Seen) => boolean,
  opts: Partial<Omit<Parameters<typeof consume>[1], 'handle' | 'signal'>> & {
    stop?: AbortController;
  } = {},
): Promise<Seen> {
  const { stop = new AbortController(), ...deps } = opts;
  const calls: Seen['calls'] = { info: [], warn: [], error: [] };
  const seen: Seen = {
    started: 0,
    events: [],
    infos: [],
    warns: [],
    errors: [],
    calls,
    tookMs: 0,
  };
  const recordTo =
    (level: keyof Seen['calls'], lines: string[]) =>
    (...args: unknown[]) => {
      calls[level].push(args);
      lines.push(String(args[0]));
    };
  const claim = tasks.claim;
  tasks.claim = (async (...args: Parameters<typeof claim>) =>
    ready(seen) ? null : claim.apply(tasks, args)) as typeof claim;
  const loop = consume(tasks, {
    queue: 'default',
    signal: stop.signal,
    onEvent: (event, task, error) => {
      seen.events.push({ event, task, error });
    },
    logger: {
      info: recordTo('info', seen.infos),
      warn: recordTo('warn', seen.warns),
      error: recordTo('error', seen.errors),
    },
    ...deps,
    handle: (task, handleOpts) => {
      seen.started += 1;
      return handle(task, handleOpts);
    },
  });
  const until = performance.now() + 15_000;
  let stoppedAt = 0;
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    while (!ready(seen)) {
      assert.ok(
        performance.now() < until,
        'the queue loop did not reach the expected state',
      );
      await delay(2);
    }
    stoppedAt = performance.now();
  } finally {
    // A failed wait still stops the loop, so the test file can exit.
    stop.abort();
    const stuck = new Promise<never>((_resolve, reject) => {
      guard = setTimeout(
        () => reject(new Error('the loop did not return after its stop')),
        10_000,
      );
    });
    try {
      await Promise.race([loop, stuck]);
    } finally {
      clearTimeout(guard);
      tasks.claim = claim;
    }
  }
  seen.tookMs = Math.round(performance.now() - stoppedAt);
  return seen;
}

const started = (seen: Seen) => seen.started > 0;
const status =
  (tasks: AnyQueue, wanted: string, row = 0) =>
  () =>
    tasks.rows[row]?.status === wanted;
const failedOnce = (tasks: AnyQueue) => () =>
  tasks.rows[0].error !== undefined && tasks.rows[0].status !== 'processing';

/** The timers that keep the process alive now (an unref'd timer is not one of them). */
const refedTimers = () =>
  process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;

/** Wait until no timer of an earlier test is left. */
async function noTimersLeft(): Promise<void> {
  const until = performance.now() + 15_000;
  while (refedTimers() > 0) {
    assert.ok(performance.now() < until, 'an earlier test left a timer');
    await new Promise((r) => setImmediate(r));
  }
}

/** A Resizer's coordination: a 30 s dead-letter cooldown, a 10 min gate TTL, and `locks`. */
const gatedBy = (locks: LockStore) => ({
  coordinationOf: () => ({ cooldownMs: 30_000, gateTtlMs: 600_000, locks }),
});

/** `base` (default: a store that holds nothing) with each call's name in `calls`. */
function recordingLocks(base?: LockStore) {
  const calls: string[] = [];
  const locks: LockStore = {
    acquire: async (...args) => {
      calls.push('acquire');
      return base ? base.acquire(...args) : true;
    },
    extend: async (...args) => {
      calls.push('extend');
      return base ? base.extend(...args) : true;
    },
    release: async (...args) => {
      calls.push('release');
      return base ? base.release(...args) : true;
    },
  };
  return { locks, calls };
}

describe('Consumer', () => {
  test('a successful task is completed and reported, without its lease token', async () => {
    const tasks = await queued(MemoryTaskQueue);
    const handled: LeasedTask[] = [];
    const seen = await run(
      tasks,
      async (task) => {
        handled.push(task);
      },
      status(tasks, 'completed'),
    );
    assert.equal(handled.length, 1);
    assert.equal('token' in handled[0], false);
    assert.equal(handled[0].attempts, 1);
    assert.deepEqual(eventNames(seen), ['completed']);
  });

  test('a failing task is retried, then dead after maxAttempts; each event carries the delivery count', async () => {
    const tasks = await queued(MemoryTaskQueue);
    const seen = await run(
      tasks,
      rejects(new Error('sharp exploded')),
      status(tasks, 'dead'),
    );
    assert.equal(seen.started, 3);
    assert.deepEqual(
      seen.events.map(({ event, task }) => [event, task.attempts]),
      [
        ['failed', 1],
        ['failed', 2],
        ['deadLettered', 3],
      ],
    );
    assert.match(tasks.rows[0].error ?? '', /sharp exploded/);
  });

  for (const [what, error] of [
    ['a media without an original', new ResizeNoOriginalError('m1')],
    ['an error with retryable: false', final()],
    [
      // Another copy's class, so not `instanceof` this one's ResizeError: only the shared brand.
      'a ResizeError of a duplicate copy of the package with retryable: false',
      {
        [Symbol.for('@adaptivestone/framework-module-resize.error')]: true,
        code: 'RESIZE_ANY',
        retryable: false,
        message: 'thrown by a duplicate copy',
      },
    ],
  ] as const) {
    test(`${what} is dead on the first failure`, async () => {
      const tasks = await queued(MemoryTaskQueue);
      const seen = await run(tasks, rejects(error), status(tasks, 'dead'));
      assert.equal(tasks.rows[0].attempts, 1);
      assert.deepEqual(eventNames(seen), ['deadLettered']);
    });
  }

  for (const [what, error] of [
    [
      // E.g. an AWS SDK v2 error: its own `retryable` field means something else.
      'an error of another library with retryable: false',
      Object.assign(new Error('AccessDenied'), {
        code: 'AccessDenied',
        retryable: false,
      }),
    ],
    [
      'a ResizeError that says nothing about retrying',
      new ResizeError('not this time', { code: 'RESIZE_PIPELINE_UNKNOWN' }),
    ],
  ] as const) {
    test(`${what} is retried after its backoff`, async () => {
      const tasks = await queued(MemoryTaskQueue, longBackoff);
      const before = Date.now();
      const seen = await run(tasks, rejects(error), failedOnce(tasks));
      assert.equal(tasks.rows[0].status, 'pending');
      assert.equal(tasks.rows[0].attempts, 1);
      assert.ok(tasks.rows[0].availableAt >= before + 60_000);
      assert.deepEqual(eventNames(seen), ['failed']);
    });
  }

  test('a task delivered more than maxAttempts times (crash loop) is dead without running', async () => {
    const tasks = await queued(MemoryTaskQueue);
    // Its workers kept dying: three expired leases already.
    Object.assign(tasks.rows[0], {
      status: 'processing',
      attempts: 3,
      token: 'old',
      leaseUntil: Date.now() - 1,
    });
    // The dead-letter call takes a while: the outcome's time, from the claim, includes it.
    const fail = tasks.fail.bind(tasks);
    tasks.fail = async (...args: Parameters<typeof fail>) => {
      await delay(30);
      return fail(...args);
    };
    const rec = recordingMetrics();
    const seen = await run(tasks, async () => {}, status(tasks, 'dead'), {
      metricsOf: () => rec,
    });
    assert.equal(seen.started, 0);
    const [{ event, error }] = seen.events;
    assert.equal(event, 'deadLettered');
    assert.equal((error as ResizeError).code, 'RESIZE_TASK_MAX_ATTEMPTS');
    assert.equal((error as ResizeError).retryable, false);
    assert.equal(seen.errors.length, 1, seen.errors.join('\n'));
    assert.match(
      seen.errors[0],
      /^resize worker: task \S+ of media \S+ is dead \(attempt 4 of 3, code RESIZE_TASK_MAX_ATTEMPTS, delivered more often than maxAttempts\) — new tasks for its media and pipeline wait \d+ ms: .*exceeded maxAttempts/,
    );
    assert.deepEqual(seen.warns, []);
    const outcomes = rec.calls.filter(({ name }) => name === 'resize.task');
    assert.equal(outcomes.length, 1);
    assert.ok(outcomes[0].value >= 25, `recorded ${outcomes[0].value} ms`);
    assert.deepEqual(outcomes[0].labels, {
      queue: 'default',
      pipeline: 'default',
      outcome: 'dead',
      code: 'RESIZE_TASK_MAX_ATTEMPTS',
    });
  });

  test('a hung task times out, its signal aborts, and it is retried', async () => {
    const tasks = await queued(MemoryTaskQueue, { taskTimeoutMs: 30 });
    let aborted = false;
    const seen = await run(
      tasks,
      (_task, { signal }) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        return never();
      },
      failedOnce(tasks),
    );
    assert.equal(aborted, true);
    const [{ event, error }] = seen.events;
    assert.equal(event, 'failed');
    assert.equal((error as ResizeError).code, 'RESIZE_TASK_TIMEOUT');
    assert.equal((error as ResizeError).retryable, true);
  });

  test('a finished handler cannot acknowledge work after an unconfirmed renewal', async () => {
    const tasks = await queued(MemoryTaskQueue, {
      leaseMs: 400,
      operationTimeoutMs: 15,
    });
    const sent = Promise.withResolvers<void>();
    tasks.renew = () => {
      sent.resolve();
      return never();
    };
    const seen = await run(
      tasks,
      () => sent.promise,
      ({ errors }) => errors.some((e) => e.includes('lease renewal failed')),
    );
    assert.deepEqual(seen.events, []);
    assert.equal(tasks.rows[0].status, 'processing');
  });

  test('consecutive claim errors back off (doubling, capped) and reset after a successful claim', async () => {
    const tasks = new MemoryTaskQueue({
      timing: { ...fastTiming, idlePollMs: 10 },
    });
    // fail ×5, then empty (success), then fail once more, then empty for good
    const script = ['fail', 'fail', 'fail', 'fail', 'fail', 'empty', 'fail'];
    const starts: number[] = [];
    tasks.claim = async () => {
      starts.push(performance.now());
      if (script[starts.length - 1] === 'fail') {
        throw new Error('db down');
      }
      return null;
    };
    const { errors } = await run(
      tasks,
      async () => {},
      () => starts.length > script.length,
    );
    // The delays the loop chose: 10, 20, 40, 80, then capped at 10 × idlePollMs = 100 (uncapped it
    // would be 160), and 10 again after the successful (empty) claim. The cap and the reset are read
    // from these, not from the clock.
    assert.deepEqual(
      errors.map((e) =>
        /\((\d+) in a row\) — retrying in (\d+) ms/.exec(e)?.slice(1),
      ),
      [
        ['1', '10'],
        ['2', '20'],
        ['3', '40'],
        ['4', '80'],
        ['5', '100'],
        ['1', '10'],
      ],
    );
    // ...and the loop did wait. Lower limits leave room, since a timer may fire a little early.
    const waited = starts[5] - starts[4];
    assert.ok(waited >= 60, `the fifth retry waited ${waited} ms`);
  });

  test('an empty claim that already waited (a long poll) is retried at once; a quick one waits idlePollMs', async () => {
    // A sleep after the long poll would be about idlePollMs; the gap allowed is half of it, so a
    // loaded machine that runs the next claim late (40 ms was seen) does not pass for a sleep.
    const idlePollMs = 240;
    for (const claimWaitMs of [260, 0]) {
      const tasks = new MemoryTaskQueue({
        timing: { ...fastTiming, idlePollMs },
      });
      const starts: number[] = [];
      let answered = 0;
      tasks.claim = async () => {
        starts.push(performance.now());
        if (starts.length === 1) {
          await delay(claimWaitMs);
          answered = performance.now();
        }
        return null;
      };
      await run(
        tasks,
        async () => {},
        () => starts.length >= 2,
      );
      if (claimWaitMs > 0) {
        const gap = starts[1] - answered;
        assert.ok(gap < idlePollMs / 2, `slept ${gap} ms after a long poll`);
      } else {
        // The loop waits until idlePollMs has passed since the claim STARTED, which it reads a
        // moment before starts[0].
        const gap = starts[1] - starts[0];
        assert.ok(
          gap >= idlePollMs - 100,
          `the next claim came after ${gap} ms`,
        );
      }
    }
  });

  test('a clock stepped back during a claim does not lengthen the idle wait', async (t) => {
    const tasks = new MemoryTaskQueue({
      timing: { ...fastTiming, idlePollMs: 50 },
    });
    const realNow = Date.now;
    let stepMs = 0;
    t.mock.method(Date, 'now', () => realNow() - stepMs);
    const claims: number[] = [];
    tasks.claim = async () => {
      claims.push(performance.now());
      stepMs = 2000;
      return null;
    };
    await run(
      tasks,
      async () => {},
      () => claims.length >= 2,
    );
    const gap = claims[1] - claims[0];
    assert.ok(gap < 1500, `the next claim came after ${gap} ms`);
  });

  test('a claim names the consumed queue, the lease and the served Resizers', async () => {
    const tasks = new MemoryTaskQueue({ timing: fastTiming });
    const claims: unknown[] = [];
    tasks.claim = async (queue, leaseMs, _signal, opts) => {
      claims.push([queue, leaseMs, opts]);
      return null;
    };
    await run(
      tasks,
      async () => {},
      () => claims.length > 0,
      { queue: 'bulk', resizers: ['a', 'b'] },
    );
    assert.deepEqual(claims, [['bulk', 30_000, { resizers: ['a', 'b'] }]]);
  });
});

describe('a task the Consumer does not accept', () => {
  const idlePollMs = 40;

  /** Run the loop with `accepts` returning false until the second claim, idlePollMs later. */
  async function declineOnce(tasks: AnyQueue) {
    // This claim is one more than maxAttempts allows, yet the task is not dead-lettered here.
    tasks.rows[0].attempts = fastTiming.maxAttempts;
    const claimedAt: number[] = [];
    const claim = tasks.claim.bind(tasks);
    tasks.claim = async (...args: Parameters<MemoryTaskQueue['claim']>) => {
      claimedAt.push(performance.now());
      return claimedAt.length === 1 ? claim(...args) : null;
    };
    const asked: LeasedTask[] = [];
    const seen = await run(
      tasks,
      async () => {},
      () => claimedAt.length >= 2,
      {
        accepts: (task) => {
          asked.push(task);
          return false;
        },
      },
    );
    assert.equal(seen.started, 0, 'the handler never ran');
    assert.deepEqual(seen.events, []);
    const gapMs = claimedAt[1] - claimedAt[0];
    // Half, since a timer may fire a little early. A loop that does not wait claims again at once.
    assert.ok(gapMs >= idlePollMs / 2, `claimed again after ${gapMs} ms`);
    return { ...seen, asked };
  }

  test('is released unprocessed, even past maxAttempts, with no event or log; the next claim waits idlePollMs', async () => {
    const tasks = await queued(ReleasingTaskQueue, { idlePollMs });
    const { calls, asked } = await declineOnce(tasks);
    assert.deepEqual(tasks.releaseCalls, ['task-1']);
    assert.equal(tasks.rows[0].status, 'pending');
    assert.equal(tasks.rows[0].attempts, 3, 'the delivery is not counted');
    assert.equal(tasks.rows[0].error, undefined);
    assert.deepEqual(calls, { info: [], warn: [], error: [] });
    assert.equal(asked.length, 1);
    assert.equal('token' in asked[0], false, 'accepts sees no lease token');
  });

  test('on a queue without release it is retried at once through fail: the delivery counts', async () => {
    const tasks = await queued(PlainTaskQueue, { idlePollMs });
    await declineOnce(tasks);
    assert.equal(tasks.rows[0].status, 'pending', 'never dead-lettered here');
    assert.equal(tasks.rows[0].attempts, 4);
    assert.ok(tasks.rows[0].availableAt <= Date.now(), 'no backoff');
    assert.match(tasks.rows[0].error ?? '', /does not accept/);
  });
});

const key = gateKey('default', 'default', 'm1', 'default');

/**
 * A queue with one task of owner 'g1', whose gate lock is held for ttlMs. The lease is long; a test
 * that needs a heartbeat passes `heartbeats`.
 */
async function gated<Q extends PlainTaskQueue = PlainTaskQueue>(
  locks: LockStore,
  timing: object = {},
  ttlMs = 5000,
  Queue: new (opts: { timing: object }) => Q = PlainTaskQueue as never,
): Promise<Q> {
  assert.equal(await locks.acquire(key, 'g1', ttlMs), true);
  return queued(Queue, { ...longBackoff, ...timing }, { gateOwner: 'g1' });
}

// A heartbeat every 400 ms, which leaves a stalled machine as long to send it; a running task holds
// its gate for 1200 ms.
const heartbeats = { leaseMs: 800 };
const heldFor = (locks: ClockLocks) =>
  (locks.entry(key)?.expiresAt ?? 0) - Date.now();

describe('a gate lock that lapsed', () => {
  // The lock the Dispatcher took expired before the worker got to the task; nobody took it. The
  // holds are exact: the Consumer takes their end on Date.now() and their TTL from it a moment
  // later, so Date stands still, or a millisecond between the two reads shortens the TTL by one.
  for (const [end, error, held] of [
    ['a retry', new Error('once'), 60_000 + 30_000],
    ['a dead-letter', final(), 30_000],
  ] as const) {
    test(`is taken back under the task owner, at the start and for the hold of ${end}`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const clock = { t: 0 };
      const locks = clockLocks(() => clock.t);
      const tasks = await gated(locks, {}, 10);
      clock.t = 100;
      let atStart: unknown;
      await run(
        tasks,
        async () => {
          await delay(5); // the start's extend, then its acquire
          atStart = locks.entry(key);
          clock.t = 100_000; // past what the start took back
          throw error;
        },
        failedOnce(tasks),
        gatedBy(locks),
      );
      // The lease and one heartbeat: after a crash a redelivery still finds the gate held.
      assert.deepEqual(atStart, {
        owner: 'g1',
        expiresAt: 100 + 30_000 + 15_000,
      });
      assert.deepEqual(locks.entry(key), {
        owner: 'g1',
        expiresAt: 100_000 + held,
      });
    });
  }
});

describe('a late answer never undoes the end of a task', () => {
  // The gate bound is min(leaseMs, 30 s): 800 ms here; the heartbeat runs every 400 ms.
  const gatedTask = (timing: object = {}) =>
    queued(
      PlainTaskQueue,
      { ...heartbeats, ...longBackoff, ...timing },
      { gateOwner: 'g1' },
    );
  const lostLease = ({ warns }: Seen) =>
    warns.some((line) => /lost its lease — left to its next/.test(line));

  test("a dead-letter's cooldown hold survives a heartbeat extend that lands after it, and the hold made again keeps no process alive", async () => {
    await noTimersLeft();
    const base = clockLocks();
    const landed = Promise.withResolvers<void>();
    const again = Promise.withResolvers<void>();
    let calls = 0;
    const { locks } = recordingLocks(base);
    locks.extend = async (...args) => {
      calls += 1;
      const call = calls;
      if (call === 2) {
        // The first heartbeat's extend is applied after the cooldown hold (past the bound).
        await delay(1200);
      }
      const held = await base.extend(...args);
      if (call === 2) {
        landed.resolve();
      }
      if (call >= 4) {
        // The cooldown hold made again: applied, and never answered.
        again.resolve();
        return never();
      }
      return held;
    };
    const tasks = await gatedTask();
    assert.equal(await base.acquire(key, 'g1', 600_000), true);
    const seen = await run(
      tasks,
      async () => {
        await delay(600); // one heartbeat runs while the task does
        throw final();
      },
      status(tasks, 'dead'),
      gatedBy(locks),
    );
    assert.deepEqual(eventNames(seen), ['deadLettered']);
    await landed.promise;
    await again.promise;
    await delay(10);
    assert.equal(refedTimers(), 0, "an unref'd timer waits for it");
    const lock = base.entry(key);
    assert.equal(lock?.owner, 'g1');
    const left = (lock?.expiresAt ?? 0) - Date.now();
    // The cooldown, not the 1200 ms the late heartbeat extend set.
    assert.ok(left > 25_000 && left <= 30_000, `held for ${left} ms`);
  });

  test('the detached signal still aborts at the deadline after run() returned', async () => {
    const tasks = await queued(ReleasingTaskQueue, { taskTimeoutMs: 30 });
    const got: HandleOpts[] = [];
    await noTimersLeft();
    // The stop lands as the task starts and the handler never settles: the timeout (30 ms) ends
    // the wait and gives the task back, long before the deadline (300 ms).
    await run(
      tasks,
      (_task, opts) => {
        got.push(opts);
        return never();
      },
      started,
      { stopGraceMs: 300 },
    );
    assert.equal(refedTimers(), 0, 'no timer keeps the process alive');
    assert.deepEqual(tasks.releaseCalls, ['task-1']);
    assert.equal(got[0].detached?.aborted, false);
    await delay(400);
    assert.equal(got[0].detached?.aborted, true);
  });

  // Date.now() may step back (an NTP correction, a VM resume) while a gate call waits.
  test('a gate wait ends at its budget on a wall clock stepped back 60 s', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const startedAt = performance.now();
    const { late, cancel } = untilDeadline(gateDeadlineIn(100));
    t.mock.timers.setTime(Date.now() - 60_000);
    try {
      await late;
    } finally {
      cancel();
    }
    const waited = performance.now() - startedAt;
    assert.ok(waited >= 60, `waited ${waited} ms`);
    assert.ok(waited < 10_000, `waited ${waited} ms`);
  });

  // These count no timers and mock no clock.
  describe('side by side', { concurrency: true }, () => {
    test("a completed task's lock stays released when a slow re-take lands after the release", async () => {
      // The Dispatcher's lock lapsed before the task started: the start extend is refused, and its
      // re-take is applied 300 ms late, after the completion released the gate.
      const base = clockLocks();
      const landed = Promise.withResolvers<void>();
      const { locks, calls } = recordingLocks(base);
      locks.acquire = async (...args) => {
        await delay(300);
        const held = await base.acquire(...args);
        landed.resolve();
        return held;
      };
      const tasks = await gatedTask();
      const seen = await run(
        tasks,
        async () => {},
        status(tasks, 'completed'),
        gatedBy(locks),
      );
      assert.deepEqual(eventNames(seen), ['completed']);
      await landed.promise;
      await delay(50); // the release, made again after the late re-take
      assert.deepEqual(calls, ['extend', 'release', 'release']);
      assert.equal(base.entry(key), undefined, 'the gate stays open');
    });

    test('an unanswered renewal expires on the confirmed lease, and a handler that ignores the abort is not waited for', async () => {
      const base = clockLocks();
      // Only the lost lease can end the task: its timeout is 10 minutes.
      const tasks = await gatedTask({ taskTimeoutMs: 600_000 });
      await base.acquire(key, 'g1', 600_000);
      tasks.renew = never;
      const seen = await run(tasks, never, lostLease, gatedBy(base));
      assert.deepEqual(seen.events, []);
      assert.equal(tasks.rows[0].status, 'processing');
      assert.ok(base.entry(key), 'the uncertain delivery releases no gate');
    });

    test('nothing is made again once a renewal reported the lease lost', async () => {
      const tasks = await gatedTask();
      const extend = Promise.withResolvers<boolean>();
      const { locks, calls } = recordingLocks();
      locks.extend = () => extend.promise;
      tasks.renew = async () => false;
      const seen = await run(tasks, never, lostLease, gatedBy(locks));
      extend.resolve(false);
      await delay(10);
      assert.deepEqual(seen.events, []);
      assert.deepEqual(calls, []);
    });

    // The first renewal is in flight when the handler resolves. It reports the lease lost 50 ms
    // later, or the worker stops waiting for it at the gate bound (800 ms) first.
    for (const [what, answers] of [
      ['reports the lease lost after the handler resolved', true],
      ['has not answered at the gate bound', false],
    ] as const) {
      test(`a renewal that ${what}: no completion, no gate release and no event`, async () => {
        const base = clockLocks();
        const { locks, calls } = recordingLocks(base);
        const tasks = await gatedTask();
        assert.equal(await base.acquire(key, 'g1', 600_000), true);
        const sent = Promise.withResolvers<void>();
        const renewed = Promise.withResolvers<boolean>();
        tasks.renew = () => {
          sent.resolve();
          return renewed.promise;
        };
        let completions = 0;
        tasks.complete = async () => {
          completions += 1;
          return true;
        };
        const seen = await run(
          tasks,
          async () => {
            await sent.promise;
            if (answers) {
              setTimeout(() => renewed.resolve(false), 50);
            }
          },
          (now) => completions > 0 || lostLease(now),
          gatedBy(locks),
        );
        assert.equal(completions, 0);
        assert.deepEqual(calls, ['extend'], 'only the extend at the start');
        assert.deepEqual(seen.events, []);
        assert.equal(tasks.rows[0].status, 'processing');
      });
    }
  });
});

describe('the dead-letter cooldown on a task queue with gatesByTask', () => {
  const queueAt1000 = async () => {
    const tasks = new MemoryTaskQueue({ timing: fastTiming, now: () => 1000 });
    // Even with a gateOwner: the task row is the gate here.
    await tasks.add({ ...newTask(), gateOwner: 'g1' });
    return tasks;
  };

  test("fail('dead') receives the Resizer's cooldownMs, and no lock is touched", async () => {
    const { locks, calls } = recordingLocks();
    const tasks = await queueAt1000();
    await run(tasks, rejects(final()), status(tasks, 'dead'), gatedBy(locks));
    assert.equal(tasks.rows[0].cooldownUntil, 31_000);
    assert.deepEqual(calls, []);
  });

  test('without coordination for the task, a dead-letter gets the default cooldown', async () => {
    const tasks = await queueAt1000();
    await run(tasks, rejects(final()), status(tasks, 'dead'));
    assert.equal(tasks.rows[0].cooldownUntil, 601_000);
  });
});

describe('Consumer metrics', () => {
  // The calls of one metric, as [value, labels, context].
  const callsOf = (sink: ReturnType<typeof recordingMetrics>, name: string) =>
    sink.calls
      .filter((call) => call.name === name)
      .map((call) => [call.value, call.labels, call.context] as const);
  const context = { taskId: 'task-1', mediaId: 'm1', attempts: 1, variants: 1 };

  /** The metrics of one task that completes with `result`. */
  const completedWith = async (result: unknown, tasks?: MemoryTaskQueue) => {
    const queue = tasks ?? (await queued(MemoryTaskQueue));
    const rec = recordingMetrics();
    await run(queue, async () => result, status(queue, 'completed'), {
      metricsOf: () => rec,
    });
    return rec;
  };

  test('a claimed task records its wait, and its completion the run with what it rendered', async () => {
    const rec = await completedWith({ requested: 1, rendered: 0 });
    assert.deepEqual(
      rec.calls.map((call) => [
        call.kind,
        call.name,
        call.labels,
        call.context,
      ]),
      [
        ['timing', 'resize.claim', { queue: 'default' }, { taskId: 'task-1' }],
        [
          'timing',
          'resize.task',
          { queue: 'default', pipeline: 'default', outcome: 'completed' },
          { ...context, rendered: 0 },
        ],
      ],
    );
    for (const call of rec.calls) {
      assert.ok(Number.isFinite(call.value) && call.value >= 0, call.name);
    }
  });

  test('a handler that resolves no number carries no rendered', async () => {
    for (const result of [undefined, null, { rendered: '5' }, 5]) {
      const [[, , got]] = callsOf(await completedWith(result), 'resize.task');
      assert.deepEqual(got, context);
    }
  });

  test('the queue label is the consumed queue; a payload naming another queue goes to the context', async () => {
    const tasks = await queued(MemoryTaskQueue);
    // A replayed or malformed message (an SQS body is the producer's) names a queue of its own.
    const claim = tasks.claim.bind(tasks);
    tasks.claim = async (...args: Parameters<typeof claim>) => {
      const task = await claim(...args);
      return task && { ...task, queue: 'elsewhere' };
    };
    const rec = await completedWith(undefined, tasks);
    assert.deepEqual(callsOf(rec, 'resize.claim')[0][1], { queue: 'default' });
    const [[, labels, got]] = callsOf(rec, 'resize.task');
    assert.equal(labels.queue, 'default');
    assert.deepEqual(got, { ...context, payloadQueue: 'elsewhere' });
  });

  test('a retried task records failed, its last attempt dead, each with the code of a module error only', async () => {
    for (const [error, code] of [
      [
        new ResizeMediaError('x', { code: 'RESIZE_SOURCE_DECODE_FAILED' }),
        { code: 'RESIZE_SOURCE_DECODE_FAILED' },
      ],
      [new Error('sharp exploded'), {}],
    ] as const) {
      const tasks = await queued(MemoryTaskQueue, { maxAttempts: 2 });
      const rec = recordingMetrics();
      await run(tasks, rejects(error), status(tasks, 'dead'), {
        metricsOf: () => rec,
      });
      const labels = { queue: 'default', pipeline: 'default', ...code };
      assert.deepEqual(
        callsOf(rec, 'resize.task').map((call) => call.slice(1)),
        [
          [{ ...labels, outcome: 'failed' }, context],
          [
            { ...labels, outcome: 'dead' },
            { ...context, attempts: 2 },
          ],
        ],
      );
      assert.equal(callsOf(rec, 'resize.claim').length, 2);
    }
  });

  test('a claim records the wait since the loop started, across a failed claim and an empty one', async () => {
    const tasks = await queued(MemoryTaskQueue, { idlePollMs: 40 });
    const claim = tasks.claim.bind(tasks);
    let claims = 0;
    tasks.claim = async (...args: Parameters<typeof claim>) => {
      claims += 1;
      if (claims === 1) {
        throw new Error('database down');
      }
      return claims === 2 ? null : claim(...args);
    };
    const [[waited]] = callsOf(
      await completedWith(undefined, tasks),
      'resize.claim',
    );
    assert.ok(waited >= 60, `waited ${waited} ms`);
  });
});

describe('what the worker logs', () => {
  /** The run of one task whose handler rejects with `thrown`, until it has failed once. */
  const failOnce = async (thrown: unknown, maxAttempts = 3) => {
    const tasks = await queued(MemoryTaskQueue, { maxAttempts });
    const seen = await run(tasks, rejects(thrown), failedOnce(tasks));
    return { ...seen, row: tasks.rows[0] };
  };

  /**
   * The console a throwing logger falls back to: it formats as the real one does, so what the real
   * one cannot format throws here too, and it writes nothing. Returns the messages it kept.
   */
  const quietConsole = (t: TestContext) => {
    const messages: string[] = [];
    for (const level of ['info', 'warn', 'error'] as const) {
      t.mock.method(console, level, (...args: unknown[]) => {
        format(...args);
        messages.push(String(args[0]));
      });
    }
    return messages;
  };
  const logSinkDown = () => {
    throw new Error('log sink down');
  };
  const brokenLogger = {
    info: logSinkDown,
    warn: logSinkDown,
    error: logSinkDown,
  };

  test('a retried failure is one warn line with its attempt, code and cause; the last attempt one error line', async () => {
    const tasks = await queued(MemoryTaskQueue, { maxAttempts: 2 });
    const { warns, errors } = await run(
      tasks,
      rejects(new ResizeError('boom', { code: 'RESIZE_SOURCE_DECODE_FAILED' })),
      status(tasks, 'dead'),
    );
    assert.equal(warns.length, 1, warns.join('\n'));
    assert.match(
      warns[0],
      /^resize worker: task \S+ of media \S+ failed \(attempt 1 of 2, code RESIZE_SOURCE_DECODE_FAILED\) — retrying in \d+ ms: .*boom$/,
    );
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(
      errors[0],
      /^resize worker: task \S+ of media \S+ is dead \(attempt 2 of 2, code \S+, last attempt\) — new tasks for its media and pipeline wait \d+ ms: .*boom$/,
    );
  });

  test('a dead-letter of a non-retryable error says so, on its last attempt too', async () => {
    for (const maxAttempts of [3, 1]) {
      const { warns, errors } = await failOnce(final('boom'), maxAttempts);
      assert.equal(errors.length, 1, errors.join('\n'));
      assert.match(
        errors[0],
        /is dead \(attempt 1 of \d, code RESIZE_ANY, not retryable\) — new tasks for its media and pipeline wait \d+ ms: .*boom$/,
      );
      assert.deepEqual(warns, []);
    }
  });

  test('only a dead line of an unexpected error passes the error to the logger', async () => {
    assert.equal((await failOnce(final())).calls.error[0].length, 1);
    const err = new Error('boom');
    assert.equal((await failOnce(err, 1)).calls.error[0][1], err);
    assert.equal((await failOnce(err)).calls.warn[0].length, 1);
  });

  test('the task row holds the same one-line text as the line', async () => {
    const err = new Error('a\nb', { cause: new Error('why') });
    const text = 'Error: a | b (cause: Error: why)';
    const retried = await failOnce(err);
    assert.equal(retried.row.error, text);
    assert.ok(retried.warns[0].endsWith(`: ${text}`), retried.warns[0]);
    const dead = await failOnce(err, 1);
    assert.equal(dead.row.error, text);
    assert.ok(dead.errors[0].endsWith(`: ${text}`), dead.errors[0]);
  });

  test('tasks.fail false writes one warn and no dead line', async () => {
    // maxAttempts 3: the retry's fail; maxAttempts 1: the dead-letter's fail.
    for (const maxAttempts of [3, 1]) {
      const tasks = await queued(MemoryTaskQueue, { maxAttempts });
      tasks.fail = async () => false;
      const seen = await run(
        tasks,
        rejects(new Error('boom')),
        ({ warns }) => warns.length > 0,
      );
      assert.deepEqual(seen.warns, [
        'resize worker: task task-1 failed, but this worker no longer holds it — left to its next delivery: Error: boom',
      ]);
      assert.deepEqual(seen.errors, []);
      assert.deepEqual(seen.events, []);
    }
  });

  test('tasks.complete false drops the result with one warn and no event', async () => {
    const tasks = await queued(MemoryTaskQueue);
    tasks.complete = async () => false;
    const seen = await run(
      tasks,
      async () => {},
      ({ warns }) => warns.length > 0,
    );
    assert.deepEqual(seen.warns, [
      'resize worker: task task-1 finished, but this worker no longer holds it — its previews are stored; the next delivery finds them fresh',
    ]);
    assert.deepEqual(seen.errors, []);
    assert.deepEqual(seen.events, []);
  });

  test('a queue that rejects fail() logs what the task had failed with', async () => {
    const tasks = await queued(MemoryTaskQueue);
    const queueDown = new Error('queue down');
    tasks.fail = rejects(queueDown);
    const { calls } = await run(
      tasks,
      rejects(new Error('boom')),
      ({ errors }) => errors.length > 0,
    );
    assert.deepEqual(calls.error[0], [
      'resize worker: failing task task-1 failed (it had failed with: Error: boom)',
      queueDown,
    ]);
  });

  test('a logger that throws never stops the loop or fails a task', async (t) => {
    const messages = quietConsole(t);
    const tasks = await queued(MemoryTaskQueue, longBackoff);
    await tasks.add(newTask({ mediaId: 'm2' }));
    const claim = tasks.claim.bind(tasks);
    let claims = 0;
    tasks.claim = async (...args: Parameters<typeof claim>) => {
      claims += 1;
      if (claims === 1) {
        throw new Error('db blip');
      }
      return claim(...args);
    };
    await run(
      tasks,
      async (task) => {
        if (task.mediaId === 'm1') {
          throw new Error('boom');
        }
      },
      status(tasks, 'completed', 1),
      {
        onEvent: () => {
          throw new Error('observer bug');
        },
        logger: brokenLogger,
      },
    );
    assert.equal(tasks.rows[0].status, 'pending');
    // Each line, written to the console instead; an observer that throws undoes no outcome.
    assert.deepEqual(
      messages.map((line) => /claiming|retrying|\w+ event/.exec(line)?.[0]),
      ['claiming', 'retrying', 'failed event', 'completed event'],
    );
  });

  test('a hostile thrown value cannot stop the loop or forge a line', async (t) => {
    // Every trap throws, as in src/helpers/log.test.ts.
    const no = () => {
      throw new Error('no');
    };
    const trapped = new Proxy(
      {},
      {
        get: no,
        has: no,
        getPrototypeOf: no,
        ownKeys: no,
        getOwnPropertyDescriptor: no,
      },
    );
    const forged = 'X\nresize worker: task forged is dead';
    const messages = quietConsole(t);
    for (const thrown of [
      trapped,
      new Error('x', { cause: trapped }),
      Object.assign(new Error(forged), { code: forged }),
      Object.defineProperty(new ResizeError('x'), 'retryable', { get: no }),
    ]) {
      for (const maxAttempts of [3, 1]) {
        messages.length = 0;
        const tasks = await queued(MemoryTaskQueue, { maxAttempts });
        await tasks.add(newTask({ mediaId: 'm2' }));
        await run(
          tasks,
          async (task) => {
            if (task.mediaId === 'm1') {
              throw thrown;
            }
          },
          status(tasks, 'completed', 1),
          { logger: brokenLogger, metricsOf: () => recordingMetrics() },
        );
        assert.notEqual(tasks.rows[0].status, 'processing');
        assert.ok(messages.length > 0);
        for (const line of messages) {
          assert.equal(line.includes('\n'), false, line);
        }
      }
    }
  });

  test('the line is written before the gate hold, so a stalled final hold cannot delay it', async () => {
    const tasks = await queued(
      PlainTaskQueue,
      { leaseMs: 200 },
      { gateOwner: 'g1' },
    );
    // The lock store stalls once the task has failed: the task's start is answered, its final hold
    // never is, and that hold is what the line must not wait for.
    let stalled = false;
    const errors: string[] = [];
    let linesAtHold: number | undefined;
    const { locks } = recordingLocks();
    locks.extend = async () => {
      if (stalled) {
        linesAtHold ??= errors.length;
        return never();
      }
      return true;
    };
    await run(
      tasks,
      async () => {
        stalled = true;
        throw final();
      },
      status(tasks, 'dead'),
      {
        ...gatedBy(locks),
        logger: {
          info() {},
          warn() {},
          error: (line: unknown) => {
            errors.push(String(line));
          },
        },
      },
    );
    assert.equal(linesAtHold, 1, 'the dead line came before the gate hold');
    assert.match(errors[0], /is dead \(attempt 1 of 3, /);
  });

  // A custom queue's `renew` may do either, inside an interval, where a throw ends the process.
  for (const [what, renew, logged] of [
    [
      'throws synchronously is logged',
      () => {
        throw new Error('renew down');
      },
      ['resize worker: lease renewal failed'],
    ],
    ['returns a plain true keeps the lease', () => true, []],
  ] as const) {
    test(`a renew that ${what}, and the task still finishes`, async () => {
      const tasks = await queued(MemoryTaskQueue, { leaseMs: 400 });
      const renewed = Promise.withResolvers<void>();
      tasks.renew = (() => {
        renewed.resolve();
        return renew();
      }) as unknown as typeof tasks.renew;
      const { warns, errors } = await run(
        tasks,
        () => renewed.promise,
        status(tasks, 'completed'),
      );
      assert.deepEqual([...warns, ...errors], logged);
    });
  }
});

describe('timers at their limit', () => {
  test('leaseMs, idlePollMs and taskTimeoutMs at the limit: a task runs, and no timer overflows', async () => {
    const overflows: string[] = [];
    const onWarning = (warning: Error) => {
      overflows.push(warning.name);
    };
    process.on('warning', onWarning);
    try {
      const tasks = await queued(MemoryTaskQueue, {
        leaseMs: 2_147_483_647,
        idlePollMs: 2_147_483_647,
        taskTimeoutMs: 2_147_483_647,
      });
      const claim = tasks.claim.bind(tasks);
      let claims = 0;
      tasks.claim = async (...args: Parameters<typeof claim>) => {
        claims += 1;
        return claim(...args);
      };
      // The loop's second claim finds nothing, and starts the idle poll the stop then ends.
      await run(
        tasks,
        async () => {},
        () => claims === 2,
      );
      assert.equal(tasks.rows[0].status, 'completed');
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(overflows, []);
    } finally {
      process.off('warning', onWarning);
    }
  });

  test('the wait after failed claims never passes the limit of a timer', () => {
    assert.equal(claimRetryDelayMs(1000, 1), 1000);
    assert.equal(claimRetryDelayMs(1000, 2), 2000);
    assert.equal(claimRetryDelayMs(1000, 100), 10_000);
    assert.equal(claimRetryDelayMs(2_147_483_647, 1), 2_147_483_647);
    assert.equal(claimRetryDelayMs(300_000_000, 100), 2_147_483_647);
  });

  test('backoff doubles per attempt up to the maximum', () => {
    const timing = timingOf(
      new MemoryTaskQueue({
        timing: { retryBackoffMs: { base: 100, max: 350 } },
      }),
      'default',
    );
    assert.deepEqual(
      [1, 2, 3, 4].map((n) => backoffMs(n, timing)),
      [100, 200, 350, 350],
    );
  });
});

test('a deadline past the longest timer still waits', async () => {
  const { late, cancel } = untilDeadline(performance.now() + MAX_TIMER_MS + 50);
  const first = await Promise.race([late, delay(30, 'waiting')]);
  cancel();
  assert.equal(first, 'waiting');
});

// Outside the group below: it blocks the event loop.
test('a lease that ran out while the handler blocked the event loop is lost: the task is not completed', async () => {
  const tasks = await queued(MemoryTaskQueue, { leaseMs: 100 });
  let completed = 0;
  tasks.complete = async () => {
    completed++;
    return true;
  };
  const seen = await run(
    tasks,
    async () => {
      const until = performance.now() + 150;
      while (performance.now() < until) {
        // No timer can fire.
      }
    },
    ({ warns, events }) => warns.length > 0 || events.length > 0,
  );
  assert.equal(completed, 0);
  assert.deepEqual(seen.events, []);
  assert.match(seen.warns[0], /task task-1 lost its lease/);
});

// These groups mostly wait, count no timers and mock no clock or console, so they run at one time.
describe('side by side', { concurrency: true }, () => {
  describe('Consumer shutdown', () => {
    test('a shutdown mid-task gives the task back unprocessed: no event, no outcome, the attempt not counted', async () => {
      const tasks = await queued(ReleasingTaskQueue);
      tasks.rows[0].attempts = 2; // this delivery is the last one allowed
      const rec = recordingMetrics();
      const seen = await run(
        tasks,
        untilAborted(new Error('variants skipped')),
        started,
        { metricsOf: () => rec },
      );
      assert.deepEqual(seen.events, []);
      assert.deepEqual(tasks.releaseCalls, ['task-1']);
      assert.equal(tasks.rows[0].status, 'pending');
      assert.equal(tasks.rows[0].attempts, 2);
      assert.ok(tasks.rows[0].availableAt <= Date.now(), 'claimable at once');
      assert.equal(tasks.rows[0].error, undefined);
      assert.match(
        seen.infos.at(-1) ?? '',
        /is back in the queue \(stopped with: .*variants skipped\)$/,
      );
      assert.deepEqual(seen.errors, []);
      // The claim is recorded (the sink is wired); the give-back records no outcome.
      assert.deepEqual(
        rec.calls.map(({ name }) => name),
        ['resize.claim'],
      );
    });

    test('a non-retryable error during shutdown is still dead-lettered, not given back', async () => {
      // The shutdown arrives while the handler inspects the source, which then proves unusable.
      const tasks = await queued(ReleasingTaskQueue);
      const seen = await run(tasks, untilAborted(final()), started);
      assert.deepEqual(eventNames(seen), ['deadLettered']);
      assert.equal(tasks.rows[0].status, 'dead');
      assert.deepEqual(tasks.releaseCalls, []);
    });

    test('a queue without release retries the stopped task at once, with no event and never dead', async () => {
      const tasks = await queued(PlainTaskQueue);
      tasks.rows[0].attempts = 2; // this delivery is the last one allowed
      const seen = await run(tasks, stoppedByShutdown, started);
      assert.deepEqual(seen.events, []);
      assert.equal(tasks.rows[0].status, 'pending');
      // fail() cannot give the attempt back: the delivery counts.
      assert.equal(tasks.rows[0].attempts, 3);
      assert.ok(tasks.rows[0].availableAt <= Date.now(), 'no backoff');
      assert.match(tasks.rows[0].error ?? '', /shutdown/);
    });

    test('a handler that completes during shutdown is completed normally', async () => {
      const tasks = await queued(ReleasingTaskQueue);
      const seen = await run(tasks, untilAborted(), started);
      assert.deepEqual(eventNames(seen), ['completed']);
      assert.equal(tasks.rows[0].status, 'completed');
      assert.deepEqual(tasks.releaseCalls, []);
    });

    test('a task claimed while the worker shuts down is given back without running', async () => {
      const tasks = await queued(ReleasingTaskQueue);
      const stop = new AbortController();
      const claim = tasks.claim.bind(tasks);
      // The claim was already in flight when the shutdown arrived.
      tasks.claim = async (...args: Parameters<typeof claim>) => {
        const task = await claim(...args);
        stop.abort();
        return task;
      };
      const seen = await run(
        tasks,
        async () => {},
        () => stop.signal.aborted,
        { stop },
      );
      assert.equal(seen.started, 0);
      assert.deepEqual(seen.events, []);
      assert.equal(tasks.rows[0].status, 'pending');
      assert.equal(tasks.rows[0].attempts, 0);
      assert.match(seen.infos.at(-1) ?? '', /is back in the queue$/);
    });

    test('a stop before the timeout gives the task back: no event, the attempt not counted', async () => {
      const tasks = await queued(ReleasingTaskQueue, { taskTimeoutMs: 30 });
      const stop = new AbortController();
      const seen = await run(
        tasks,
        // The deploy lands as the task starts, before its timeout; the handler never settles.
        () => {
          stop.abort();
          return never();
        },
        started,
        { stop },
      );
      assert.deepEqual(seen.events, []);
      assert.deepEqual(tasks.releaseCalls, ['task-1']);
      assert.equal(tasks.rows[0].status, 'pending');
      assert.equal(tasks.rows[0].attempts, 0);
      assert.equal(tasks.rows[0].error, undefined);
    });

    test('a timeout before the stop still fails as a timeout', async () => {
      const tasks = await queued(ReleasingTaskQueue, { taskTimeoutMs: 30 });
      const stop = new AbortController();
      const seen = await run(
        tasks,
        // The timeout aborts the task signal; the deploy lands right after it, before the task's end.
        (_task, { signal }) => {
          signal.addEventListener('abort', () => stop.abort(), { once: true });
          return never();
        },
        () => stop.signal.aborted,
        { stop },
      );
      assert.deepEqual(
        seen.events.map(({ event, error }) => [
          event,
          (error as ResizeError).code,
        ]),
        [['failed', 'RESIZE_TASK_TIMEOUT']],
      );
      assert.deepEqual(tasks.releaseCalls, []);
      assert.equal(tasks.rows[0].attempts, 1);
    });

    test('a handler that settles after a stop-first timeout does not change the outcome', async () => {
      const tasks = await queued(ReleasingTaskQueue, {
        leaseMs: 400,
        taskTimeoutMs: 300,
      });
      // A renewal sent at 200 ms answers at 600 ms: the task's end (the timeout, at 300 ms) waits for
      // it, and the handler settles meanwhile, at 450 ms.
      const renew = tasks.renew.bind(tasks);
      tasks.renew = async (task, leaseMs) => {
        const held = await renew(task, leaseMs);
        await delay(400);
        return held;
      };
      const stop = new AbortController();
      const seen = await run(
        tasks,
        async () => {
          stop.abort();
          await delay(450);
        },
        started,
        { stop },
      );
      assert.deepEqual(seen.events, []);
      assert.deepEqual(tasks.releaseCalls, []);
      assert.equal(tasks.rows[0].status, 'processing');
      assert.equal(tasks.rows[0].attempts, 1);
    });

    test('a task whose lease was lost before the shutdown is neither released nor failed', async () => {
      const tasks = await queued(ReleasingTaskQueue, heartbeats);
      // Another worker took the task over.
      tasks.renew = async () => {
        tasks.rows[0].token = 'another-worker';
        return false;
      };
      const failCalls: string[] = [];
      const fail = tasks.fail.bind(tasks);
      tasks.fail = async (...args: Parameters<typeof fail>) => {
        failCalls.push(args[0].taskId);
        return fail(...args);
      };
      const stop = new AbortController();
      const seen = await run(
        tasks,
        (task, opts) => {
          // The deploy arrives right after the lease is gone.
          opts.signal.addEventListener('abort', () => stop.abort(), {
            once: true,
          });
          return untilAborted(new Error('lease lost'))(task, opts);
        },
        () => stop.signal.aborted,
        { stop },
      );
      // The lease was known to be lost: no terminal call at all, so the new holder keeps it.
      assert.deepEqual(tasks.releaseCalls, []);
      assert.deepEqual(failCalls, []);
      assert.deepEqual(seen.events, []);
      assert.equal(tasks.rows[0].token, 'another-worker');
    });
  });

  // Real, short waits: the tests of a describe that share nothing run side by side.
  describe('stopGraceMs: one deadline after the stop', {
    concurrency: true,
  }, () => {
    test('a handler that settles in the grace is given back, its attempts unchanged', async () => {
      const tasks = await queued(ReleasingTaskQueue);
      const seen = await run(
        tasks,
        // Its last variant ends 50 ms after the stop, well inside the grace.
        async (task, opts) => {
          try {
            await stoppedByShutdown(task, opts);
          } finally {
            await delay(50);
          }
        },
        started,
        { stopGraceMs: 1000 },
      );
      assert.deepEqual(tasks.releaseCalls, ['task-1']);
      assert.equal(tasks.rows[0].status, 'pending');
      assert.equal(tasks.rows[0].attempts, 0);
      assert.deepEqual(seen.events, []);
    });

    test('without stopGraceMs a handler gets the stop signal, and its detached signal never aborts', async () => {
      const tasks = await queued(ReleasingTaskQueue);
      const got: HandleOpts[] = [];
      await run(
        tasks,
        (task, opts) => {
          got.push(opts);
          return stoppedByShutdown(task, opts);
        },
        started,
      );
      assert.equal(got[0].stop?.aborted, true);
      assert.equal(got[0].detached?.aborted, false);
      assert.deepEqual(tasks.releaseCalls, ['task-1']);
    });

    test('a handler that ignores the stop is detached at the deadline: no queue, gate or renewal call and no event, then or later', async () => {
      // A 400 ms heartbeat: renewals and gate extends go on while the grace runs.
      const tasks = await queued(ReleasingTaskQueue, heartbeats, {
        gateOwner: 'g1',
      });
      const locks = clockLocks();
      const got: HandleOpts[] = [];
      const late: string[] = [];
      // Every call the worker could make for the task, recorded from the stop deadline on: in the
      // detach itself, as the loop returns, and later.
      const watch = (target: object, prefix: string, names: string[]) => {
        for (const name of names) {
          const real = Reflect.get(target, name) as (
            ...a: unknown[]
          ) => unknown;
          Object.assign(target, {
            [name]: (...args: unknown[]) => {
              if (got[0]?.detached?.aborted) {
                late.push(`${prefix}.${name}`);
              }
              return real.apply(target, args);
            },
          });
        }
      };
      watch(tasks, 'tasks', ['renew', 'complete', 'fail', 'release']);
      watch(locks, 'locks', ['extend', 'acquire', 'release']);
      const finish = Promise.withResolvers<void>();
      const seen = await run(
        tasks,
        (_task, opts) => {
          got.push(opts);
          return finish.promise;
        },
        started,
        { stopGraceMs: 600, ...gatedBy(locks) },
      );
      assert.ok(seen.tookMs < 5000, `run() resolved after ${seen.tookMs} ms`);
      assert.equal(got[0].stop?.aborted, true);
      assert.equal(got[0].detached?.aborted, true);
      finish.resolve(); // the detached work ends after the deadline
      await delay(500); // longer than a heartbeat
      assert.deepEqual(late, []);
      assert.deepEqual(seen.events, []);
      assert.equal(tasks.rows[0].status, 'processing');
      assert.equal(tasks.rows[0].attempts, 1);
      assert.match(
        seen.warns.join('\n'),
        /task task-1 was still running at the stop deadline \(stopGraceMs 600 ms\) — detached/,
      );
    });

    // What the task does so that its end makes the call that hangs, and that call's name in the line.
    for (const [hung, what, handle] of [
      ['claim', 'claiming a task', stoppedByShutdown],
      ['complete', 'completing task task-1', untilAborted()],
      // Not retryable: the task ends with fail('dead'), not a give-back.
      ['fail', 'failing task task-1', untilAborted(final())],
      ['release', 'giving task task-1 back', stoppedByShutdown],
    ] as const) {
      test(`a ${hung} that never answers ends the loop at the deadline, with no event`, async () => {
        const tasks = await queued(ReleasingTaskQueue);
        let called = false;
        Object.assign(tasks, {
          [hung]: () => {
            called = true;
            return never();
          },
        });
        const seen = await run(
          tasks,
          handle,
          // The claim hangs before any task starts: the stop comes once it was called.
          hung === 'claim' ? () => called : started,
          { stopGraceMs: 100 },
        );
        assert.ok(seen.tookMs < 5000, `run() resolved after ${seen.tookMs} ms`);
        assert.deepEqual(seen.events, []);
        const line = `resize worker: ${what} had not answered at the stop deadline (stopGraceMs 100 ms) — left to its lease`;
        assert.ok(seen.warns.includes(line), seen.warns.join('\n'));
      });
    }

    test('a lock store that never answers holds a stopped task for the grace, not the gate bound', async () => {
      // The gate bound is min(leaseMs, 30 s): 30 s here.
      const tasks = await queued(
        ReleasingTaskQueue,
        { leaseMs: 60_000 },
        { gateOwner: 'g1' },
      );
      const { locks } = recordingLocks();
      locks.extend = never;
      const seen = await run(tasks, stoppedByShutdown, started, {
        stopGraceMs: 100,
        ...gatedBy(locks),
      });
      assert.ok(seen.tookMs < 5000, `run() resolved after ${seen.tookMs} ms`);
      // Sent after the cut: an answer already there wins.
      assert.deepEqual(tasks.releaseCalls, ['task-1']);
      assert.match(
        seen.infos.join('\n'),
        /shutdown — task task-1 is back in the queue/,
      );
      assert.doesNotMatch(seen.warns.join('\n'), /back had not answered/);
      // Gate I/O continues best effort; returning the delivery does not wait for it.
      assert.deepEqual(seen.errors, []);
    });

    test('a renewal that never answers holds a stopped task for the grace, not the gate bound', async () => {
      // A 300 ms heartbeat, and a gate bound of 600 ms.
      const tasks = await queued(ReleasingTaskQueue, { leaseMs: 600 });
      let renewed = false;
      tasks.renew = () => {
        renewed = true;
        return never();
      };
      const seen = await run(tasks, stoppedByShutdown, () => renewed, {
        stopGraceMs: 50,
      });
      // The line names the deadline that ended the wait.
      assert.ok(
        seen.warns.includes(
          'resize worker: the lease renewal of task task-1 had not answered at the stop deadline (stopGraceMs 50 ms) — the task ends without its answer',
        ),
        seen.warns.join('\n'),
      );
      assert.deepEqual(tasks.releaseCalls, []);
    });

    test('stopGraceMs 0: an answer already there still lands', async () => {
      const tasks = await queued(ReleasingTaskQueue);
      await run(tasks, stoppedByShutdown, started, { stopGraceMs: 0 });
      assert.deepEqual(tasks.releaseCalls, ['task-1']);
      assert.equal(tasks.rows[0].status, 'pending');
    });

    test('a queue call cut at the deadline that rejects later is no unhandled rejection', async (t) => {
      const unhandled: unknown[] = [];
      const push = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', push);
      t.after(() => {
        process.off('unhandledRejection', push);
      });
      const tasks = await queued(ReleasingTaskQueue);
      const answer = Promise.withResolvers<boolean>();
      tasks.complete = () => answer.promise;
      const seen = await run(tasks, untilAborted(), started, {
        stopGraceMs: 50,
      });
      answer.reject(new Error('the database went away'));
      await delay(20);
      assert.deepEqual(unhandled, []);
      // The deadline cut the call: its later rejection is not waited for, nor logged as a failure.
      assert.match(seen.warns.join('\n'), /completing task task-1 had not/);
      assert.deepEqual(seen.errors, []);
    });
  });

  describe('the gate lock on a task queue without gatesByTask', {
    concurrency: true,
  }, () => {
    test('is extended when the task starts and on every heartbeat, and released on completion', async () => {
      const locks = clockLocks();
      const tasks = await gated(locks, heartbeats);
      const left: number[] = [];
      await run(
        tasks,
        async () => {
          left.push(heldFor(locks));
          await delay(1500); // past the first hold (1200 ms): only heartbeats keep it
          left.push(heldFor(locks));
        },
        status(tasks, 'completed'),
        gatedBy(locks),
      );
      assert.ok(
        left[0] <= 1200,
        `held for ${left[0]} ms when the task started`,
      );
      assert.ok(left[1] > 0, `held for ${left[1]} ms after 1500 ms`);
      assert.equal(locks.entry(key), undefined, 'released on completion');
    });

    test('a retry holds it for the backoff plus one lease', async () => {
      const locks = clockLocks();
      // A 1 s lease, so the window below is wide and still tells the lease apart.
      const tasks = await gated(locks, { leaseMs: 1000 });
      const seen = await run(
        tasks,
        rejects(new Error('once')),
        failedOnce(tasks),
        gatedBy(locks),
      );
      assert.deepEqual(eventNames(seen), ['failed']);
      const left = heldFor(locks);
      assert.ok(left > 60_000 && left <= 61_000, `held for ${left} ms`);
    });

    test("a dead-letter holds it for the Resizer's cooldownMs, before the deadLettered event fires", async () => {
      const locks = clockLocks();
      const tasks = await gated(locks);
      // What the observer sees of the gate lock, read inside the event handler.
      const atEvent: { event: TaskEvent; owner?: string; left: number }[] = [];
      await run(tasks, rejects(final()), () => atEvent.length > 0, {
        onEvent: (event) => {
          const owner = locks.entry(key)?.owner;
          atEvent.push({ event, owner, left: heldFor(locks) });
        },
        ...gatedBy(locks),
      });
      const [{ event, owner, left }] = atEvent;
      assert.equal(event, 'deadLettered');
      assert.equal(owner, 'g1');
      // The cooldown, not the 45 s a running task holds it for.
      assert.ok(left > 29_000 && left <= 30_000, `held for ${left} ms`);
    });

    test('a lock another request took over after it expired stays theirs', async () => {
      let t = 0;
      const locks = clockLocks(() => t);
      const tasks = await gated(locks, {}, 10);
      t = 100; // g1's lock expired, and a new request took the gate
      assert.equal(await locks.acquire(key, 'g2', 10_000), true);
      const seen = await run(
        tasks,
        async () => {},
        status(tasks, 'completed'),
        gatedBy(locks),
      );
      assert.deepEqual(eventNames(seen), ['completed']);
      assert.deepEqual(locks.entry(key), { owner: 'g2', expiresAt: 10_100 });
    });

    test('a rejecting lock store is logged and never changes the outcome', async () => {
      const locks = clockLocks();
      const tasks = await gated(locks);
      locks.extend = rejects(new Error('lock store down'));
      locks.release = rejects(new Error('lock store down'));
      const seen = await run(
        tasks,
        async () => {},
        status(tasks, 'completed'),
        gatedBy(locks),
      );
      assert.deepEqual(eventNames(seen), ['completed']);
      assert.deepEqual(
        seen.calls.error.map(([line, err]) => [line, String(err)]),
        ['extending', 'releasing'].map((action) => [
          `resize worker: ${action} the gate lock of task task-1 failed`,
          'Error: lock store down',
        ]),
      );
    });

    test('a task without gateOwner touches no lock', async () => {
      const { locks, calls } = recordingLocks();
      const tasks = await queued(PlainTaskQueue, heartbeats);
      await tasks.add(newTask({ mediaId: 'm2' }));
      const seen = await run(
        tasks,
        async (task) => {
          if (task.mediaId === 'm2') {
            throw final();
          }
          await delay(600); // past a heartbeat
        },
        status(tasks, 'dead', 1),
        gatedBy(locks),
      );
      assert.deepEqual(eventNames(seen), ['completed', 'deadLettered']);
      assert.deepEqual(calls, []);
    });

    for (const [outcome, error, ending] of [
      ['resolves', undefined, ''],
      ['rejects', new Error('boom'), ': Error: boom'],
    ] as const) {
      test(`after a known lease loss a handler that ${outcome} leads to no terminal call, no gate call and no event`, async () => {
        const base = clockLocks();
        const { locks, calls } = recordingLocks(base);
        // The last attempt: a failure would be dead.
        const tasks = await gated(
          base,
          { ...heartbeats, maxAttempts: 1 },
          60_000,
        );
        // The renewal says the lease is gone, although the stale lease would still accept a write
        // (as SQS accepts the delete of an old receipt): only the Consumer can hold back.
        tasks.renew = async () => false;
        const terminal: string[] = [];
        for (const op of ['complete', 'fail'] as const) {
          tasks[op] = async () => {
            terminal.push(op);
            return true;
          };
        }
        let atStart: unknown;
        const seen = await run(
          tasks,
          (task, opts) => {
            atStart = base.entry(key);
            return untilAborted(error)(task, opts);
          },
          ({ warns }) => warns.length > 0,
          gatedBy(locks),
        );
        assert.deepEqual(terminal, []);
        assert.deepEqual(calls, ['extend'], 'only the extend at the start');
        assert.deepEqual(base.entry(key), atStart, 'as the start left it');
        assert.equal(tasks.rows[0].status, 'processing');
        assert.deepEqual(seen.events, []);
        assert.deepEqual(seen.warns, [
          `resize worker: task task-1 lost its lease — left to its next delivery${ending}`,
        ]);
        assert.deepEqual(seen.errors, []);
      });
    }

    // gateTtlMs, not the lease and heartbeat (45 s) a running task holds it for.
    for (const [what, opts] of [
      ['given back at shutdown', {}],
      ['the worker does not accept', { accepts: () => false }],
    ] as const) {
      test(`a task ${what} holds it for gateTtlMs, as a freshly queued task does`, async () => {
        const locks = clockLocks();
        const tasks = await gated(locks, {}, 5000, ReleasingTaskQueue);
        await run(
          tasks,
          stoppedByShutdown,
          (seen) => started(seen) || tasks.releaseCalls.length > 0,
          { ...opts, ...gatedBy(locks) },
        );
        assert.deepEqual(tasks.releaseCalls, ['task-1']);
        assert.equal(locks.entry(key)?.owner, 'g1');
        const left = heldFor(locks);
        assert.ok(left > 595_000 && left <= 600_000, `held for ${left} ms`);
      });
    }

    test('a slow lock store gets one heartbeat extend at a time, and the release follows the task', async () => {
      // Each extend takes longer than a heartbeat (400 ms), and less than the gate bound (800 ms).
      const base = clockLocks();
      let extends_ = 0;
      let pending = 0;
      let most = 0;
      const slow: LockStore = {
        acquire: base.acquire,
        extend: async (...args) => {
          extends_ += 1;
          pending += 1;
          most = Math.max(most, pending);
          const held = await base.extend(...args);
          await delay(600);
          pending -= 1;
          return held;
        },
        release: base.release,
      };
      const tasks = await gated(slow, { ...heartbeats, taskTimeoutMs: 60_000 });
      await run(
        tasks,
        () => delay(2400),
        status(tasks, 'completed'),
        gatedBy(slow),
      );
      assert.equal(most, 1, 'one extend at a time');
      // The extends run one after another: 1 + 2400 / 600 = 5 at most. One queued per heartbeat
      // would make about 1 + 2400 / 400 = 7.
      assert.ok(extends_ >= 2 && extends_ <= 5, `${extends_} extends`);
      assert.equal(base.entry(key), undefined, 'released');
    });
  });

  describe('a lock store that never answers', { concurrency: true }, () => {
    const hanging = (): LockStore => ({
      acquire: never,
      extend: never,
      release: never,
    });

    test('each task completes about one bound after its handler, and the loop keeps consuming', async () => {
      // The gate bound is min(leaseMs, 30 s): 1 s here.
      const leaseMs = 1000;
      const tasks = await queued(
        PlainTaskQueue,
        { leaseMs },
        { gateOwner: 'g1' },
      );
      await tasks.add(newTask({ mediaId: 'm2', gateOwner: 'g2' }));
      const handled: number[] = [];
      const completed: number[] = [];
      await run(
        tasks,
        async () => {
          handled.push(performance.now());
        },
        () => completed.length === 2,
        {
          onEvent: () => {
            completed.push(performance.now());
          },
          ...gatedBy(hanging()),
        },
      );
      assert.deepEqual(
        tasks.rows.map((row) => row.status),
        ['completed', 'completed'],
      );
      for (const [i, end] of completed.entries()) {
        // Checked as less than two bounds: a loaded machine runs the bound's timer late.
        const waited = end - handled[i];
        assert.ok(
          waited < 2 * leaseMs,
          `task ${i} completed after ${waited} ms`,
        );
      }
    });

    test('the task timeout aborts the handler at once, while a gate call hangs', async () => {
      const tasks = await queued(
        PlainTaskQueue,
        { leaseMs: 60_000, taskTimeoutMs: 50, ...longBackoff },
        { gateOwner: 'g1' },
      );
      // Only the abort lets the start extend answer: an abort that waited for it would never come.
      const aborted = Promise.withResolvers<boolean>();
      const { locks } = recordingLocks();
      locks.extend = () => aborted.promise;
      const seen = await run(
        tasks,
        (_task, { signal }) => {
          signal.addEventListener('abort', () => aborted.resolve(true));
          return never();
        },
        failedOnce(tasks),
        gatedBy(locks),
      );
      assert.equal(
        (seen.events[0].error as ResizeError).code,
        'RESIZE_TASK_TIMEOUT',
      );
    });

    test('run() resolves within one bound after the shutdown', async () => {
      const leaseMs = 1000;
      const tasks = await queued(
        ReleasingTaskQueue,
        { leaseMs },
        { gateOwner: 'g1' },
      );
      const { tookMs } = await run(
        tasks,
        stoppedByShutdown,
        started,
        gatedBy(hanging()),
      );
      assert.ok(tookMs < 2 * leaseMs, `run() resolved after ${tookMs} ms`);
      assert.deepEqual(tasks.releaseCalls, ['task-1']);
    });
  });

  // A task observer is host code the loop waits for, so one that never settles must not stop the loop:
  // the wait has a bound, and what still runs then goes on beside the next task.
  describe('a task observer that never settles', () => {
    const observerLines = ({ warns }: Seen) =>
      warns.filter((line) => /observers of task/.test(line));

    test('the loop goes on after taskTimeoutMs, and one warn line names the event, the task and the wait', async () => {
      const tasks = await queued(MemoryTaskQueue, {
        taskTimeoutMs: 30,
        ...longBackoff,
      });
      await tasks.add(newTask({ mediaId: 'm2' }));
      const seen = await run(
        tasks,
        async (task) => {
          if (task.mediaId === 'm1') {
            throw new Error('the bucket did not answer');
          }
        },
        status(tasks, 'completed', 1),
        { onEvent: (event) => (event === 'failed' ? never() : undefined) },
      );
      const lines = observerLines(seen);
      assert.equal(lines.length, 1);
      assert.match(
        lines[0],
        /the failed observers of task task-1 did not settle within \d+ ms \(taskTimeoutMs is 30 ms\)/,
      );
    });

    test('a fast tap is still awaited in order, before the next task', async () => {
      const tasks = await queued(MemoryTaskQueue);
      await tasks.add(newTask({ mediaId: 'm2' }));
      const order: string[] = [];
      const seen = await run(
        tasks,
        async (task) => {
          order.push(`handle ${task.mediaId}`);
        },
        () => order.length === 6,
        {
          onEvent: async (_event, task) => {
            order.push(`tap ${task.mediaId}`);
            await delay(20);
            order.push(`tapped ${task.mediaId}`);
          },
        },
      );
      assert.deepEqual(order, [
        'handle m1',
        'tap m1',
        'tapped m1',
        'handle m2',
        'tap m2',
        'tapped m2',
      ]);
      assert.deepEqual(observerLines(seen), []);
    });

    test('a tap that rejects after the bound is logged, and is no unhandled rejection', async () => {
      const tasks = await queued(MemoryTaskQueue, { taskTimeoutMs: 20 });
      const seen = await run(
        tasks,
        async () => {},
        ({ errors }) => errors.length === 1,
        {
          onEvent: async () => {
            await delay(60);
            throw new Error('the host could not delete it');
          },
        },
      );
      assert.equal(observerLines(seen).length, 1);
      assert.match(seen.errors[0], /completed event handler failed/);
    });

    // A stop must return within the grace. It is 5 s, which consumer.process.test.ts waits out once in a
    // real process; here it is short, and only it can end these waits: taskTimeoutMs is 10 minutes.
    describe('during a stop', { concurrency: true }, () => {
      const observerStopGraceMs = 300;
      const longTask = { leaseMs: 60_000, taskTimeoutMs: 600_000 };
      const endedByTheGrace = (waited: number, seen: Seen) => {
        assert.ok(waited >= observerStopGraceMs / 2, `only ${waited} ms`);
        const lines = observerLines(seen);
        assert.equal(lines.length, 1);
        assert.match(
          lines[0],
          /the completed observers of task .+ did not settle within \d+ ms \(the worker is stopping, and waits 300 ms at most\)/,
        );
      };

      test('a stop during the wait returns the grace after the stop, and the warn line says it was a stop', async () => {
        const tasks = await queued(MemoryTaskQueue, longTask);
        let waitStart = Number.POSITIVE_INFINITY;
        const seen = await run(
          tasks,
          async () => {},
          // Stopped later than the grace after the wait started, which must not shorten it.
          () => performance.now() - waitStart >= observerStopGraceMs,
          {
            observerStopGraceMs,
            onEvent: () => {
              waitStart = performance.now();
              return never();
            },
          },
        );
        endedByTheGrace(seen.tookMs, seen);
      });

      test('a stop more than the grace before the task ends: a tap that never settles still gets the grace, from the start of the wait', async () => {
        const tasks = await queued(MemoryTaskQueue, longTask);
        let waitStart = 0;
        const seen = await run(
          tasks,
          () => delay(observerStopGraceMs + 50),
          started,
          {
            observerStopGraceMs,
            onEvent: () => {
              waitStart = performance.now();
              return never();
            },
          },
        );
        endedByTheGrace(performance.now() - waitStart, seen);
      });

      test('a tap that settles within the grace is waited for', async () => {
        const tasks = await queued(MemoryTaskQueue, longTask);
        let wrote = false;
        const seen = await run(tasks, async () => {}, started, {
          observerStopGraceMs,
          onEvent: async () => {
            await delay(50);
            wrote = true;
          },
        });
        assert.equal(wrote, true);
        assert.deepEqual(observerLines(seen), []);
      });

      test('a wait that taskTimeoutMs ends first names taskTimeoutMs, not the stop', async () => {
        const tasks = await queued(MemoryTaskQueue, { taskTimeoutMs: 100 });
        const seen = await run(tasks, async () => {}, started, {
          onEvent: never,
        });
        const lines = observerLines(seen);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /\(taskTimeoutMs is 100 ms\)/);
      });
    });
  });
});
