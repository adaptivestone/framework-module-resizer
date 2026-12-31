// Worker startup wiring, including its checks, task routing and diagnostic messages.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import sharp from 'sharp';
import { ResizeSetupError } from './errors.ts';
import {
  Resizer,
  type ResizerOptions,
  resetResizerForTests,
} from './resizer.ts';
import {
  fakeMedia,
  memoryLocks,
  memoryStorage,
  PlainTaskQueue,
  ReleasingTaskQueue,
} from './testHelpers/fakes.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type { ResizeLogger } from './types.d.ts';
import { prepareServing, runWorker } from './worker.ts';

const silentLogger = { info() {}, warn() {}, error() {} };

const make = (options: Partial<ResizerOptions>): Resizer =>
  new Resizer({
    register: true,
    config: makeImageConfig(),
    storage: memoryStorage().storage,
    media: fakeMedia(),
    locks: memoryLocks(),
    logger: silentLogger,
    ...options,
  });

afterEach(resetResizerForTests);

test('a task of another Resizer waits for its backoff, also on a queue that can give it back', async (t) => {
  const tasks = new ReleasingTaskQueue({
    timing: { idlePollMs: 1, retryBackoffMs: { base: 60_000, max: 60_000 } },
  });
  const resizer = make({ tasks });
  await tasks.add({
    resizer: 'other',
    queue: 'default',
    mediaId: 'm',
    pipeline: 'default',
    previews: [],
  });
  const stop = new AbortController();
  const [row] = tasks.rows;
  const watch = setInterval(() => {
    if (row.error || tasks.releaseCalls.length > 0) {
      stop.abort();
    }
  }, 1);
  t.after(() => clearInterval(watch));
  await runWorker({
    signal: stop.signal,
    resizers: [resizer],
    logger: silentLogger,
  });
  assert.deepEqual(tasks.releaseCalls, []);
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 1);
  assert.ok(row.availableAt > Date.now() + 30_000);
  assert.equal(
    row.error,
    "ResizeSetupError: resize worker: Resizer 'other' is not served by this worker (pass it in runWorker({ resizers }) or construct it before the worker starts)",
  );
});

test('prepareServing names each queue once, the served Resizers and the task queues', async () => {
  const tasks = new PlainTaskQueue();
  const resizer = make({ tasks });
  const serving = await prepareServing({
    queue: ['default', 'default'],
    logger: silentLogger,
  });
  assert.deepEqual(serving?.queues, ['default']);
  assert.deepEqual(serving?.resizers, [resizer]);
  assert.deepEqual([...(serving?.lanes[0].carriers.keys() ?? [])], [tasks]);
});

test('prepareServing writes no start line: that one is the worker process', async () => {
  const infos: string[] = [];
  await prepareServing({
    resizers: [make({ tasks: new PlainTaskQueue() })],
    logger: { info: (m: string) => infos.push(m), warn() {}, error() {} },
  });
  assert.deepEqual(
    infos.filter((m) => m.startsWith('resize worker started')),
    [],
  );
});

test('prepareServing resolves undefined and logs when no Resizer has a task queue', async () => {
  const lines: string[] = [];
  const logger = {
    info() {},
    warn() {},
    error: (m: string) => lines.push(m),
  };
  assert.equal(
    await prepareServing({ resizers: [make({})], logger }),
    undefined,
  );
  assert.match(lines.join('\n'), /no Resizer has a task queue/);
});

test('prepareServing tunes Sharp last: a start check that fails leaves it as it is', async (t) => {
  const before = sharp.concurrency();
  t.after(() => sharp.concurrency(before));
  // The task queue's own verify() is the last check of all, so tuning anywhere before it fails here.
  const tasks = new PlainTaskQueue();
  let broken = true;
  tasks.verify = async () => {
    if (broken) {
      throw new ResizeSetupError('the last check');
    }
  };
  const resizer = make({ tasks });
  const tuned = { concurrency: before + 1, cache: true };
  await assert.rejects(
    prepareServing({
      resizers: [resizer],
      sharp: tuned,
      logger: silentLogger,
    }),
    { message: 'the last check' },
  );
  assert.equal(sharp.concurrency(), before);
  broken = false;
  await prepareServing({
    resizers: [resizer],
    sharp: tuned,
    logger: silentLogger,
  });
  assert.equal(sharp.concurrency(), before + 1);
});

test('worker startup refuses a profile format that Sharp cannot write', async () => {
  await assert.rejects(
    prepareServing({
      resizers: [
        make({
          tasks: new PlainTaskQueue(),
          config: makeImageConfig({ encode: { formats: { raw: {} } } }),
          profiles: {
            card: {
              mode: 'inside',
              width: 160,
              formats: ['raw'],
            },
          },
        }),
      ],
      logger: silentLogger,
    }),
    { code: 'RESIZE_ENGINE_FORMAT_UNSUPPORTED' },
  );
});

for (const part of ['storage', 'media', 'locks'] as const) {
  test(`worker startup fails when the check of its ${part} part fails`, async () => {
    const parts = {
      storage: memoryStorage().storage,
      media: fakeMedia(),
      locks: memoryLocks(),
    };
    const notReady = async () => {
      throw new ResizeSetupError('not ready');
    };
    Object.assign(parts[part], { verify: notReady });
    await assert.rejects(
      prepareServing({
        resizers: [make({ tasks: new PlainTaskQueue(), ...parts })],
        logger: silentLogger,
      }),
      { message: 'not ready' },
    );
  });
}

// Worker diagnostics are pinned whole because hosts match them in alerts. The line on a
// coordination that cannot be read has no way to fire: see coordinationOf.
interface Wording {
  what: string;
  // Rejects, or logs, or both: the test reads the lines it logged, then what it rejected with.
  run: (opts: { logger: ResizeLogger }) => Promise<unknown>;
  worker: string[];
}
const WORDINGS: Wording[] = [
  {
    what: 'an empty queue list',
    run: (opts) => prepareServing({ ...opts, queue: [] }),
    worker: [
      'resize worker: `queue` must be a queue name or a non-empty list of them',
    ],
  },
  {
    what: 'a blank queue name',
    run: (opts) => prepareServing({ ...opts, queue: [''] }),
    worker: [
      "resize worker: every queue name must be a non-empty string (got '')",
    ],
  },
  {
    what: 'an empty resizers list',
    run: (opts) => prepareServing({ ...opts, resizers: [] }),
    worker: [
      'resize worker: the `resizers` list is empty — pass the Resizers this worker serves',
    ],
  },
  {
    what: 'no Resizer constructed',
    run: (opts) => prepareServing(opts),
    worker: [
      'resize worker: no Resizer constructed — construct your Resizers in the worker process before starting it',
    ],
  },
  {
    what: 'two Resizers under one name',
    run: (opts) => {
      const first = make({ name: 'x', tasks: new PlainTaskQueue() });
      resetResizerForTests();
      const second = make({ name: 'x', tasks: new PlainTaskQueue() });
      return prepareServing({ ...opts, resizers: [first, second] });
    },
    worker: [
      "resize worker: the `resizers` list names 'x' twice — list each Resizer once",
    ],
  },
  {
    what: 'no task queue at all',
    run: (opts) => prepareServing({ ...opts, resizers: [make({})] }),
    worker: ['resize worker: no Resizer has a task queue (inline-only wiring)'],
  },
  {
    what: 'a name no task queue serves',
    run: (opts) =>
      prepareServing({
        ...opts,
        queue: 'bulk',
        resizers: [
          make({ tasks: new PlainTaskQueue({ queues: ['default'] }) }),
        ],
      }),
    worker: [
      "resize worker: a task queue does not serve queue 'bulk' — skipping it",
      "resize worker: no task queue serves queue 'bulk'",
    ],
  },
  {
    what: 'an unlisted Resizer on the same task queue',
    run: (opts) => {
      const tasks = new PlainTaskQueue();
      const served = make({ tasks });
      make({ name: 'other', tasks });
      return prepareServing({ ...opts, resizers: [served] });
    },
    worker: [
      "resize worker: Resizer(s) 'other' share a task queue this worker consumes for queue 'default' but are not in the `resizers` list — the worker would claim their tasks without running them; list them too, or give them their own task queue",
    ],
  },
  {
    what: 'an unlisted Resizer whose task queue does not load',
    run: (opts) => {
      const served = make({ tasks: new PlainTaskQueue() });
      make({
        name: 'other',
        tasks: () => {
          throw new Error('no load');
        },
      });
      return prepareServing({ ...opts, resizers: [served] });
    },
    worker: [
      "resize worker: the task queue of Resizer(s) 'other' failed to load, so whether it is one this worker consumes for queue 'default' could not be determined — fix that task queue (the load error is the cause)",
    ],
  },
];

for (const { what, run, worker } of WORDINGS) {
  test(`what a worker says about ${what}`, async () => {
    const lines: string[] = [];
    const line = (message: string) => {
      lines.push(message);
    };
    await run({
      logger: { info: line, warn: line, error: line },
    }).catch((err: Error) => line(err.message));
    assert.deepEqual(lines, worker);
  });
}
