import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { SharpEngine } from './engines/sharp.ts';
import {
  ResizeMediaError,
  ResizeSecurityError,
  ResizeSetupError,
  ResizeStorageError,
} from './errors.ts';
import {
  Resizer,
  type ResizerOptions,
  resetResizerForTests,
} from './resizer.ts';
import { RoutingTaskQueue } from './routing.ts';
import {
  clockLocks,
  docMedia,
  MemoryTaskQueue,
  PlainTaskQueue,
  ReleasingTaskQueue,
  recordingMetrics,
} from './testHelpers/fakes.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import { workUntil } from './testHelpers/work.ts';
import type { MediaLike, ProfileCatalog } from './types.d.ts';
import { processTask, runWorker } from './worker.ts';

const logger = { info() {}, warn() {}, error() {} };
const source = await sharp({
  create: { width: 64, height: 48, channels: 3, background: '#f00' },
})
  .png()
  .toBuffer();
const profiles = {
  thumb: { geometry: { mode: 'width', width: 10 }, formats: ['webp'] },
  large: {
    geometry: { mode: 'inside', width: 30, height: 30 },
    formats: ['webp'],
  },
} as const satisfies ProfileCatalog;
const fast = { idlePollMs: 2, retryBackoffMs: { base: 5, max: 5 } };
afterEach(resetResizerForTests);

async function world(options: Partial<ResizerOptions> = {}, file?: MediaLike) {
  const media: MediaLike = file ?? {
    id: 'm1',
    original: {
      storageRef: { key: 'source' },
      sourceRevision: 'source-1',
      format: 'png',
      width: 64,
      height: 48,
    },
    previews: [],
  };
  const docs = new Map([[String(media.id), media]]);
  const store = docMedia(docs);
  const tasks = new MemoryTaskQueue({ timing: fast });
  let uploads = 0;
  const resizer = new Resizer({
    profiles,
    config: makeImageConfig({ formats: ['webp'] }),
    logger,
    storage: {
      download: async () => source,
      upload: async ({ key }) => {
        uploads++;
        return { key };
      },
      publicUrl: (ref) => `/media/${(ref as { key: string }).key}`,
    },
    media: store,
    locks: clockLocks(),
    tasks,
    ...options,
  });
  await resizer.ready();
  return {
    resizer,
    media,
    docs,
    store,
    tasks: options.tasks ?? tasks,
    uploads: () => uploads,
  };
}
async function rendered(resizer: Resizer, tasks: MemoryTaskQueue) {
  await workUntil({ logger, resizers: [resizer] }, () =>
    tasks.rows.every(
      (row) => row.status === 'completed' || row.status === 'dead',
    ),
  );
}

test('a queued compiled profile becomes a ready read and is not generated twice', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({ tasks });
  assert.deepEqual(
    s.resizer.read(s.media, ['thumb']).map((row) => row.status),
    ['missing'],
  );
  assert.equal(
    (await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' }))[0].status,
    'accepted',
  );
  const [payload] = tasks.rows[0].task.previews;
  assert.equal(payload.profile, 'thumb');
  assert.equal(payload.sizeKey, '@thumb');
  assert.ok(payload.recipe);
  assert.equal(payload.sourceRevision, 'source-1');
  assert.ok(payload.generation);
  await rendered(s.resizer, tasks);
  assert.equal(s.resizer.read(s.media, ['thumb'])[0].status, 'ready');
  assert.equal(
    (await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' }))[0].status,
    'alreadyReady',
  );
  assert.equal(s.uploads(), 1);
});

test('a queued profile carries only catalog identity and revisions while geometry stays in the worker', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({ tasks });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  assert.deepEqual(Object.keys(tasks.rows[0].task.previews[0]).sort(), [
    'format',
    'generation',
    'profile',
    'recipe',
    'sizeKey',
    'sourceRevision',
  ]);
  await rendered(s.resizer, tasks);
  assert.equal(s.media.previews?.[0].actualWidth, 10);
});

for (const field of ['recipe', 'sourceRevision', 'generation'] as const) {
  test(`a queued profile with a superseded ${field} cannot render`, async () => {
    const tasks = new MemoryTaskQueue({ timing: fast });
    const s = await world({ tasks });
    await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
    tasks.rows[0].task.previews[0][field] = 'superseded';
    await rendered(s.resizer, tasks);
    assert.equal(s.uploads(), 0);
    assert.equal(s.media.previews?.length, 0);
  });
}

test('a new source revision in the durable union renders without another read', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({ tasks });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  assert.ok(s.media.original);
  s.media.original = { ...s.media.original, sourceRevision: 'source-2' };
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  assert.equal(tasks.rows.length, 1);
  assert.equal(tasks.rows[0].task.previews.length, 2);
  await rendered(s.resizer, tasks);
  assert.equal(s.uploads(), 1);
  assert.equal(s.media.previews?.[0].sourceRevision, 'source-2');
  assert.equal(s.resizer.read(s.media, ['thumb'])[0].status, 'ready');
});

test('additional demand arriving during rendering survives completion and gets its own delivery', async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let first = true;
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({
    tasks,
    pipelines: {
      default: {
        steps: [
          async (raster) => {
            if (first) {
              first = false;
              started.resolve();
              await resume.promise;
            }
            return raster;
          },
        ],
      },
    },
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  const stop = new AbortController();
  const working = runWorker({
    logger,
    resizers: [s.resizer],
    signal: stop.signal,
  });
  try {
    await started.promise;
    assert.equal(
      (await s.resizer.ensure('m1', ['large'], { mode: 'queue' }))[0].status,
      'accepted',
    );
    resume.resolve();
    const deadline = Date.now() + 5000;
    while (
      s.resizer
        .read(s.media, ['thumb', 'large'])
        .some((row) => row.status !== 'ready')
    ) {
      assert.ok(Date.now() < deadline);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  } finally {
    resume.resolve();
    stop.abort();
    await working;
  }
  assert.equal(tasks.rows.length, 1);
  assert.equal(tasks.leases.length, 2);
  assert.equal(s.uploads(), 2);
});

for (const [name, error, retryable] of [
  ['a security refusal', new ResizeSecurityError('refused'), false],
  [
    'a final media refusal',
    new ResizeMediaError('unusable', { retryable: false }),
    false,
  ],
  ['a transient storage failure', new ResizeStorageError('temporary'), true],
] as const) {
  test(`${name} keeps its retry policy through profile processing`, async () => {
    const tasks = new MemoryTaskQueue({ timing: { ...fast, maxAttempts: 2 } });
    let downloads = 0;
    const s = await world({
      tasks,
      storage: {
        download: async () => {
          downloads++;
          throw error;
        },
        upload: async () => ({ key: 'unused' }),
        publicUrl: () => '/unused',
      },
    });
    await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
    await rendered(s.resizer, tasks);
    assert.equal(tasks.rows[0].status, 'dead');
    assert.equal(tasks.rows[0].attempts, retryable ? 2 : 1);
    assert.equal(downloads, retryable ? 2 : 1);
  });
}

test('a source above the decoded pixel limit is dead-lettered without uploading', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({
    tasks,
    config: makeImageConfig({
      formats: ['webp'],
      limits: { sourcePixels: 100 },
    }),
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await rendered(s.resizer, tasks);
  assert.equal(tasks.rows[0].status, 'dead');
  assert.equal(tasks.rows[0].attempts, 1);
  assert.equal(s.uploads(), 0);
});

test('an upload failure is retried and a successful retry stores one profile row', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  let uploads = 0;
  const s = await world({
    tasks,
    storage: {
      download: async () => source,
      upload: async ({ key }) => {
        if (++uploads === 1) {
          throw new ResizeStorageError('temporary');
        }
        return { key };
      },
      publicUrl: () => '/preview',
    },
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await rendered(s.resizer, tasks);
  assert.equal(tasks.rows[0].attempts, 2);
  assert.equal(s.media.previews?.length, 1);
  assert.equal(s.resizer.read(s.media, ['thumb'])[0].status, 'ready');
});

test('a final variant failure preserves a successful sibling profile', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const engine = new SharpEngine();
  const encode = engine.encode.bind(engine);
  engine.encode = async (raster, request, options) => {
    if (request.format === 'webp' && raster.info.width === 10) {
      throw new ResizeMediaError('refused webp', { retryable: false });
    }
    return encode(raster, request, options);
  };
  const s = await world({
    tasks,
    engine,
    profiles: {
      web: { geometry: { mode: 'width', width: 10 }, formats: ['webp'] },
      jpeg: { geometry: { mode: 'width', width: 10 }, formats: ['jpeg'] },
    },
    config: makeImageConfig({ formats: ['webp', 'jpeg'] }),
  });
  await s.resizer.ensure('m1', ['web', 'jpeg'], { mode: 'queue' });
  await rendered(s.resizer, tasks);
  assert.deepEqual(
    s.resizer.read(s.media, ['web', 'jpeg']).map((row) => row.status),
    ['missing', 'ready'],
  );
  assert.equal(tasks.rows[0].status, 'dead');
});

test('an explicit worker list serves independently constructed Resizers with the same media id', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const a = await world({ name: 'a', tasks });
  const b = await world({ name: 'b', tasks });
  await Promise.all([
    a.resizer.ensure('m1', ['thumb'], { mode: 'queue' }),
    b.resizer.ensure('m1', ['large'], { mode: 'queue' }),
  ]);
  await workUntil({ logger, resizers: [a.resizer, b.resizer] }, () =>
    tasks.rows.every((row) => row.status === 'completed'),
  );
  assert.equal(a.media.previews?.[0].resizer, 'a');
  assert.equal(b.media.previews?.[0].resizer, 'b');
  assert.equal(a.media.previews?.[0].sizeKey, '@thumb');
  assert.equal(b.media.previews?.[0].sizeKey, '@large');
});

test('a queue that filters claims leaves an unlisted Resizer unclaimed', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const a = await world({ name: 'a', tasks });
  const b = await world({ name: 'b', tasks });
  await a.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await b.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await workUntil(
    { logger, resizers: [a.resizer] },
    () => tasks.rows[0].status === 'completed',
  );
  assert.equal(tasks.rows[1].status, 'pending');
  assert.equal(tasks.rows[1].attempts, 0);
  assert.equal(b.uploads(), 0);
});

for (const releases of [false, true]) {
  test(`an unserved Resizer on an unfiltered queue is ${releases ? 'given back' : 'failed with backoff'}`, async () => {
    const tasks = releases
      ? new ReleasingTaskQueue({ timing: fast })
      : new PlainTaskQueue({ timing: { ...fast, maxAttempts: 1 } });
    const s = await world({ tasks });
    // A foreign deployment's task is rejected before any media or profile is read.
    await tasks.add({
      resizer: 'other-process',
      queue: 'default',
      mediaId: 'foreign',
      pipeline: 'default',
      previews: [],
    });
    const foreign = tasks.rows[0];
    await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
    const own = tasks.rows.find((row) => row.task.resizer === s.resizer.name);
    assert.ok(own);
    await workUntil(
      { logger, resizers: [s.resizer] },
      () => own.status === 'completed',
    );
    assert.equal(foreign.status, releases ? 'pending' : 'dead');
    if (releases) {
      assert.equal(foreign.attempts, 0);
    } else {
      assert.match(foreign.error ?? '', /not served/);
    }
    assert.equal(s.uploads(), 1);
  });
}

test('an explicitly registered unserved sharer prevents an unfiltered worker from starting', async () => {
  const tasks = new PlainTaskQueue({ timing: fast });
  const a = await world({ name: 'a', register: true, tasks });
  await world({ name: 'b', register: true, tasks });
  await assert.rejects(
    runWorker({ logger, resizers: [a.resizer], signal: AbortSignal.abort() }),
    (error: unknown) =>
      error instanceof ResizeSetupError &&
      error.code === 'RESIZE_QUEUE_SHARED_RESIZER_UNLISTED',
  );
});

test('an empty worker list and two different instances with one name fail before claiming', async () => {
  await assert.rejects(
    runWorker({ logger, resizers: [], signal: AbortSignal.abort() }),
    (error: unknown) =>
      error instanceof ResizeSetupError && error.code === 'RESIZE_NO_RESIZER',
  );
  const first = await world({ name: 'same' });
  const second = await world({ name: 'same' });
  await assert.rejects(
    runWorker({
      logger,
      resizers: [first.resizer, second.resizer],
      signal: AbortSignal.abort(),
    }),
    (error: unknown) =>
      error instanceof ResizeSetupError &&
      error.code === 'RESIZE_DUPLICATE_RESIZER',
  );
});

test('listing one instance twice starts only one consumer', async () => {
  const s = await world();
  assert.equal(
    await runWorker({
      logger,
      resizers: [s.resizer, s.resizer],
      signal: AbortSignal.abort(),
    }),
    true,
  );
});

test('eager-only Resizers have no work to consume', async () => {
  const s = await world({ tasks: undefined });
  // world supplies a task queue unless the property is explicitly overridden.
  const eager = new Resizer({
    profiles,
    logger,
    storage: s.resizer.storage,
    media: s.resizer.media,
  });
  assert.equal(
    await runWorker({ logger, resizers: [eager], signal: AbortSignal.abort() }),
    false,
  );
});

test('unknown queue names fail before any task is claimed', async () => {
  const tasks = new MemoryTaskQueue({ queues: ['default'] });
  const s = await world({ tasks });
  await assert.rejects(
    runWorker({
      logger,
      resizers: [s.resizer],
      queue: 'missing',
      signal: AbortSignal.abort(),
    }),
    (error: unknown) =>
      error instanceof ResizeSetupError &&
      error.code === 'RESIZE_QUEUE_NOT_SERVED',
  );
  assert.equal(tasks.claims.length, 0);
});

test('a worker consumes each router lane with that queue timing', async () => {
  const normal = new MemoryTaskQueue({ timing: { ...fast, leaseMs: 1000 } });
  const bulk = new MemoryTaskQueue({ timing: { ...fast, leaseMs: 2000 } });
  const s = await world({
    tasks: new RoutingTaskQueue({ default: normal, bulk }),
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await s.resizer.ensure('m1', ['large'], { mode: 'queue', queue: 'bulk' });
  await workUntil(
    { logger, resizers: [s.resizer], queue: ['default', 'bulk'] },
    () =>
      [...normal.rows, ...bulk.rows].every((row) => row.status === 'completed'),
  );
  assert.equal(normal.claims[0].leaseMs, 1000);
  assert.equal(bulk.claims[0].leaseMs, 2000);
  assert.equal(s.media.previews?.length, 2);
});

test('work on an unconsumed queue stays pending while lazy reads use the default queue', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({ tasks });
  await s.resizer.ensure('m1', ['large'], { mode: 'queue', queue: 'bulk' });
  const lazy = await s.resizer.readAndQueue(s.media, ['thumb']);
  assert.equal(lazy.view[0].status, 'missing');
  assert.equal(lazy.demand[0].status, 'accepted');
  await workUntil(
    { logger, resizers: [s.resizer] },
    () => tasks.rows[1].status === 'completed',
  );
  assert.equal(tasks.rows[0].status, 'pending');
  assert.equal(tasks.rows[0].attempts, 0);
});

test('task observers and event-bus notifications expose attempts without the lease token', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const emitted: { name: string; args: unknown[] }[] = [];
  let downloads = 0;
  const s = await world({
    tasks,
    events: {
      emit: (name, ...args) => {
        emitted.push({ name, args });
      },
    },
    storage: {
      download: async () => {
        if (++downloads === 1) {
          throw new ResizeStorageError('temporary');
        }
        return source;
      },
      upload: async ({ key }) => ({ key }),
      publicUrl: () => '/preview',
    },
  });
  const failed: number[] = [];
  const completed: number[] = [];
  s.resizer.hook('onTaskFailed', (task) => {
    failed.push(task.attempts);
    assert.equal('token' in task, false);
  });
  s.resizer.hook('afterTaskComplete', (task) => {
    completed.push(task.attempts);
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await rendered(s.resizer, tasks);
  assert.deepEqual(failed, [1]);
  assert.deepEqual(completed, [2]);
  assert.ok(emitted.some((event) => event.name === 'resize:onTaskFailed'));
});

test('worker metrics record the task outcome and flush each sink once', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const metrics = recordingMetrics();
  const s = await world({ tasks, metrics });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await rendered(s.resizer, tasks);
  assert.ok(
    metrics.calls.some(
      (call) =>
        call.name === 'resize.task' && call.labels.outcome === 'completed',
    ),
  );
  assert.equal(metrics.flushes, 1);
});

test('a throwing observer or host logger cannot undo a committed profile', async () => {
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({
    tasks,
    logger: {
      info() {
        throw Error('logger');
      },
      warn() {
        throw Error('logger');
      },
      error() {
        throw Error('logger');
      },
    },
  });
  s.resizer.hook('afterTaskComplete', () => {
    throw Error('observer');
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  await rendered(s.resizer, tasks);
  assert.equal(s.resizer.read(s.media, ['thumb'])[0].status, 'ready');
  assert.equal(tasks.rows[0].attempts, 1);
});

test('processTask rejects an unknown registered Resizer rather than using another storage', async () => {
  await assert.rejects(
    processTask({
      resizer: 'missing',
      queue: 'default',
      taskId: 't',
      mediaId: 'm1',
      pipeline: 'default',
      previews: [],
      attempts: 1,
    }),
    (error: unknown) =>
      error instanceof ResizeSetupError && error.code === 'RESIZE_NO_RESIZER',
  );
});

test('worker stop settings reject malformed deadlines without claiming', async () => {
  const s = await world();
  for (const stopGraceMs of [-1, 1.5, 2147483648]) {
    await assert.rejects(
      runWorker({
        logger,
        resizers: [s.resizer],
        signal: AbortSignal.abort(),
        stopGraceMs,
      }),
      /stopGraceMs/,
    );
  }
});

test('worker shutdown reaches profile steps through their stop signal', async () => {
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const resume = Promise.withResolvers<void>();
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({
    tasks,
    pipelines: {
      default: {
        steps: [
          async (raster, meta) => {
            entered.resolve(meta.signal);
            await resume.promise;
            return raster;
          },
        ],
      },
    },
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  const stop = new AbortController();
  const worker = runWorker({
    logger,
    resizers: [s.resizer],
    signal: stop.signal,
    stopGraceMs: 1000,
  });
  try {
    const signal = await entered.promise;
    assert.ok(signal);
    stop.abort();
    assert.equal(signal.aborted, true);
  } finally {
    resume.resolve();
    stop.abort();
    await worker;
  }
});

test('a detached profile step starts no late upload or media commit after the worker deadline', async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const tasks = new MemoryTaskQueue({ timing: fast });
  const s = await world({
    tasks,
    pipelines: {
      default: {
        steps: [
          async (raster) => {
            entered.resolve();
            await resume.promise;
            finished.resolve();
            return raster;
          },
        ],
      },
    },
  });
  await s.resizer.ensure('m1', ['thumb'], { mode: 'queue' });
  const stop = new AbortController();
  const worker = runWorker({
    logger,
    resizers: [s.resizer],
    signal: stop.signal,
    stopGraceMs: 20,
  });
  try {
    await entered.promise;
    stop.abort();
    await worker;
    resume.resolve();
    await finished.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(s.uploads(), 0);
    assert.equal(s.store.commitCalls.length, 0);
    assert.equal(s.media.previews?.length, 0);
    assert.equal(tasks.rows[0].status, 'processing');
  } finally {
    resume.resolve();
    stop.abort();
    await worker;
  }
});

async function signalledProcess(file: string, marker: string) {
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--import',
      fileURLToPath(new URL('./testHelpers/noAws.ts', import.meta.url)),
      fileURLToPath(new URL(file, import.meta.url)),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  let signalledAt = 0;
  const exited = Promise.withResolvers<{
    code: number | null;
    elapsed: number;
  }>();
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    if (!signalledAt && stdout.includes(marker)) {
      signalledAt = performance.now();
      child.kill('SIGTERM');
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.once('error', exited.reject);
  child.once('exit', (code) => {
    exited.resolve({ code, elapsed: performance.now() - signalledAt });
  });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    exited.reject(
      new Error(`worker process did not exit: ${stdout} ${stderr}`),
    );
  }, 12000);
  try {
    const result = await exited.promise;
    assert.ok(signalledAt, `${stdout} ${stderr}`);
    return { ...result, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  }
}

test('a real profile worker with a hung observer logs its stop, flushes, and exits after SIGTERM', {
  timeout: 15000,
}, async () => {
  const result = await signalledProcess(
    './testHelpers/hungObserverWorker.ts',
    'the tap is hanging',
  );
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.elapsed < 8000, `${result.elapsed} ms`);
  assert.match(result.stdout, /observers.*did not settle/);
  assert.match(result.stdout, /resize worker stopped/);
  assert.match(result.stdout, /runWorker returned/);
});

test('a real profile worker detaches a stalled step and exits at its deadline without late I/O', {
  timeout: 15000,
}, async () => {
  const result = await signalledProcess(
    './testHelpers/stalledStepWorker.ts',
    'the step is stalled',
  );
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.elapsed < 5000, `${result.elapsed} ms`);
  assert.match(result.stdout, /stop deadline.*detached/);
  assert.match(result.stdout, /resize worker stopped/);
  assert.match(
    result.stdout,
    /runWorker returned; preview uploads 0; commits 0/,
  );
});
