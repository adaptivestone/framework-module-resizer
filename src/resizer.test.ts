import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import sharp from 'sharp';
import { defaultCoordination } from './config/resize.ts';
import type { LockStore } from './contracts/locks.ts';
import type { MediaStore } from './contracts/media.ts';
import type { Pipeline } from './contracts/pipeline.ts';
import type { ResizeStorage } from './contracts/storage.ts';
import { ResizeConfigError, ResizeSetupError } from './errors.ts';
import { FrameworkLockStore } from './framework/locks.ts';
import { FrameworkMediaStore } from './framework/media.ts';
import { FrameworkResizer } from './framework/resizer.ts';
import { LogMetrics, NoopMetrics } from './metrics.ts';
import {
  getResizer,
  listResizers,
  metricsOf,
  Resizer,
  type ResizerOptions,
  resetResizerForTests,
  sharedPart,
  taskCoordinationOf,
  verifyRouteOf,
  verifyServicesOf,
} from './resizer.ts';
import { markUnavailable, RoutingTaskQueue } from './routing.ts';
import {
  docMedia,
  fakeMedia,
  MemoryTaskQueue,
  memoryLocks,
  memoryStorage,
  PlainTaskQueue,
  recordingMetrics,
} from './testHelpers/fakes.ts';
import {
  makeImageConfig,
  makeResizeConfig,
} from './testHelpers/resizeConfig.ts';

const profiles = {
  card: {
    mode: 'cover',
    width: 10,
    height: 10,
    formats: ['webp'],
  },
} as const;
const source = () => ({
  id: 'm1',
  original: { storageRef: 'original', sourceRevision: 'a' },
  previews: [],
  resizeGenerations: {},
});

// ---------------------------------------------------------------------------
// Fakes. The Resizer stores passed driver references verbatim (identity checks);
// FrameworkResizer fills omitted parts with framework-driver instances (instanceof
// checks) and takes the logger from the fake app installed here.
// ---------------------------------------------------------------------------

const fakeStorage = (): ResizeStorage => ({
  download: async () => Buffer.alloc(0),
  upload: async () => ({ key: 'k' }),
  publicUrl: () => '',
});

// A fake app with a silent logger and no event bus. The Resizer reads the app when it is
// constructed, so install this before constructing the Resizer.
function installFakeApp(): void {
  resetAppInstance();
  setAppInstance({
    getConfig: () => makeResizeConfig(),
    getModel: () => ({}),
    logger: { info() {}, warn() {}, error() {} },
  } as never);
}

// The minimal valid options: only `storage` is required.
const baseOpts = () => ({ storage: fakeStorage() });

beforeEach(() => {
  installFakeApp();
});

afterEach(() => {
  resetResizerForTests();
  resetAppInstance();
});

// ---------------------------------------------------------------------------
// Constructor + wiring semantics (02 · §6, delta #12)
// ---------------------------------------------------------------------------

describe('Resizer constructor — driver wiring', () => {
  test('FrameworkResizer fills the media store, and the lock store only beside a queue without gatesByTask', async () => {
    const eager = new FrameworkResizer(baseOpts());
    assert.ok(eager.media instanceof FrameworkMediaStore);
    await eager.ready();
    assert.equal(eager.locks, undefined); // no `queue` section: inline only
    resetResizerForTests();
    const tasks = new MemoryTaskQueue();
    const gating = new FrameworkResizer({ ...baseOpts(), tasks });
    assert.ok(gating.media instanceof FrameworkMediaStore);
    assert.equal(gating.locks, undefined);
    assert.equal(gating.tasks, tasks);
    resetResizerForTests();
    const plain = new FrameworkResizer({
      ...baseOpts(),
      tasks: new PlainTaskQueue(),
    });
    assert.ok(plain.locks instanceof FrameworkLockStore);
  });

  test('keeps passed drivers (no defaulting when provided)', () => {
    const storage = fakeStorage();
    const tasks = new MemoryTaskQueue();
    const media = fakeMedia();
    const locks = memoryLocks();
    const r = new FrameworkResizer({
      storage,
      tasks,
      media,
      locks,
    });
    assert.equal(r.storage, storage);
    assert.equal(r.tasks, tasks);
    assert.equal(r.media, media);
    assert.equal(r.locks, locks);
  });

  test('task queue is undefined when the config has no queue (inline-only host)', async () => {
    const r = new FrameworkResizer(baseOpts());
    await r.ready();
    assert.equal(r.tasks, undefined);
    assert.equal(
      new Resizer({ ...baseOpts(), name: 'core', media: fakeMedia() }).tasks,
      undefined,
    );
  });

  test('throws a named error when storage is missing (JS host / half-filled wiring)', () => {
    // A JS host could omit the required `storage` — fail loudly at construction with a NAMED
    // error, not a downstream TypeError (02 · §6 review fix).
    assert.throws(
      () => new Resizer({ media: fakeMedia() } as never),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_STORAGE_REQUIRED' &&
        // The message points at nothing the package does not ship.
        !err.message.includes('§'),
    );
    // The bad construction must NOT have claimed the active slot.
    assert.throws(() => getResizer(), /no Resizer named 'default'/);
  });

  test('an explicit invalid config is rejected at construction without claiming the name', () => {
    resetAppInstance();
    assert.throws(
      () =>
        new Resizer({
          storage: fakeStorage(),
          media: fakeMedia(),
          config: { ...makeImageConfig(), upload: null } as never,
        }),
      /upload must be an object/,
    );
    assert.throws(() => getResizer(), /no Resizer named 'default'/);
  });

  test('a framework Resizer reads its config file lazily; verify() reports a bad one', async () => {
    // Constructed before any framework app exists: nothing is read yet.
    resetAppInstance();
    const r = new FrameworkResizer(baseOpts());
    setAppInstance({
      getConfig: () => ({ mediaModelName: 'File', upload: null }),
      getModel: () => ({}),
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    await assert.rejects(() => r.verify(), /upload must be an object/);
  });

  test('a framework Resizer built before the app works once the app exists', () => {
    resetAppInstance();
    const r = new FrameworkResizer(baseOpts());
    setAppInstance({
      getConfig: () => makeResizeConfig({ upload: { formats: ['webp'] } }),
      getModel: () => ({}),
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    assert.deepEqual(r.config.upload.formats, ['webp']);
  });

  test('the default media store loads from the Resizer’s own media model', async () => {
    const asked: string[] = [];
    resetAppInstance();
    setAppInstance({
      getConfig: () => makeResizeConfig(), // mediaModelName 'File'
      getModel: (name: string) => {
        asked.push(name);
        return { findById: async () => null };
      },
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    const photos = new FrameworkResizer({
      ...baseOpts(),
      name: 'photos',
      config: makeResizeConfig({ mediaModelName: 'Photo' }),
    });
    const files = new FrameworkResizer(baseOpts());
    await photos.media.loadMedia('m1');
    await files.media.loadMedia('m2');
    assert.deepEqual(asked, ['Photo', 'File']);
  });

  test('seeds pipelines from options', async () => {
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#ff0000' },
    })
      .png()
      .toBuffer();
    const ran: string[] = [];
    const photo: Pipeline = {
      steps: [
        async (img) => {
          ran.push('photo');
          return img;
        },
      ],
    };
    const r = new FrameworkResizer({
      storage: {
        download: async () => png,
        upload: async () => ({ key: 'k' }),
        publicUrl: () => '',
      },
      pipelines: { photo },
      media: docMedia(new Map([['m1', source()]])),
      profiles: { card: { ...profiles.card, pipeline: 'photo' } },
      hooks: { onPreviewGenerated: (row) => ran.push(row.format) },
    });
    r.hook('onPreviewGenerated', (row) => ran.push(row.sizeKey));
    assert.equal(r.hasPipeline('photo'), true);
    const [result] = (await r.ensure('m1', ['card'], { mode: 'inline' }))
      .results;
    assert.equal(result.status, 'created');
    assert.deepEqual(ran, ['photo', 'webp', '@card']);
  });
});

describe('drivers given as functions', () => {
  const silent = { info() {}, warn() {}, error() {} };

  test('are called once, on first use, sync or async — even under concurrent calls', async () => {
    const storage = fakeStorage();
    const media = fakeMedia();
    const locks = memoryLocks();
    const tasks = new MemoryTaskQueue();
    const calls: string[] = [];
    const r = new Resizer({
      logger: silent,
      storage: () => {
        calls.push('storage');
        return storage;
      },
      media: async () => {
        calls.push('media');
        return media;
      },
      locks: () => {
        calls.push('locks');
        return locks;
      },
      tasks: async () => {
        calls.push('tasks');
        return tasks;
      },
    });
    assert.deepEqual(calls, []);
    for (const part of ['storage', 'media', 'locks', 'tasks'] as const) {
      assert.throws(
        () => r[part],
        (err: unknown) =>
          err instanceof ResizeSetupError &&
          err.code === 'RESIZE_NOT_READY' &&
          err.message.includes(part),
      );
    }
    await Promise.all([r.ready(), r.ready(), r.verify()]);
    assert.deepEqual(calls.sort(), ['locks', 'media', 'storage', 'tasks']);
    assert.equal(r.storage, storage);
    assert.equal(r.media, media);
    assert.equal(r.locks, locks);
    assert.equal(r.tasks, tasks);
    await r.ready();
    assert.equal(calls.length, 4);
  });

  test('a part given as an object is usable while another is still loading', () => {
    const media = fakeMedia();
    const r = new Resizer({
      logger: silent,
      storage: async () => fakeStorage(),
      media,
    });
    assert.equal(r.media, media);
    assert.equal(r.locks, undefined); // not given: inline only, nothing to wait for
    assert.equal(r.tasks, undefined);
    assert.throws(() => r.storage, /has not loaded `storage`/);
  });

  test('a failed load rejects, and the next call tries again', async () => {
    let attempts = 0;
    const storage = fakeStorage();
    const r = new Resizer({
      logger: silent,
      media: fakeMedia(),
      storage: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('optional peer missing');
        }
        return storage;
      },
    });
    await assert.rejects(() => r.verify(), /optional peer missing/);
    await r.ready();
    assert.equal(attempts, 2);
    assert.equal(r.storage, storage);
  });

  test('a part that loaded is kept when a sibling fails; only the failed part is retried', async () => {
    let storageCalls = 0;
    let mediaCalls = 0;
    const storage = fakeStorage();
    const media = fakeMedia();
    const r = new Resizer({
      logger: silent,
      storage: async () => {
        storageCalls += 1;
        return storage;
      },
      media: async () => {
        mediaCalls += 1;
        if (mediaCalls === 1) {
          throw new Error('db not up');
        }
        return media;
      },
    });
    await assert.rejects(() => r.ready(), /db not up/);
    // Concurrent calls after the failure share one retry of the failed part.
    await Promise.all([r.ready(), r.ready()]);
    await r.ready();
    assert.equal(storageCalls, 1);
    assert.equal(mediaCalls, 2);
    assert.equal(r.storage, storage);
    assert.equal(r.media, media);
  });

  test('ready() validates a lazy config, and reads it again after a failure', async () => {
    let reads = 0;
    const r = new Resizer({
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      config: () => {
        reads += 1;
        return reads === 1
          ? ({ ...makeImageConfig(), upload: null } as never)
          : makeImageConfig();
      },
    });
    await assert.rejects(
      () => r.ready(),
      (err: unknown) => err instanceof ResizeConfigError,
    );
    await r.ready();
    await r.ready();
    assert.equal(reads, 2);
  });

  test('a failed lazy task queue stays not ready until it loads', async () => {
    let taskCalls = 0;
    const tasks = new MemoryTaskQueue();
    const r = new Resizer({
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks: async () => {
        taskCalls += 1;
        if (taskCalls === 1) {
          throw new Error('queue not up');
        }
        return tasks;
      },
    });
    await assert.rejects(() => r.ready(), /queue not up/);
    assert.throws(
      () => r.tasks,
      (err: unknown) =>
        err instanceof ResizeSetupError && err.code === 'RESIZE_NOT_READY',
    );
    await r.ready();
    assert.equal(r.tasks, tasks);
    assert.equal(taskCalls, 2);
  });

  test('a loader that returns nothing for a required part is a setup error', async () => {
    const noStorage = new Resizer({
      name: 'a',
      logger: silent,
      storage: () => undefined as never,
      media: fakeMedia(),
    });
    await assert.rejects(
      () => noStorage.ready(),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_STORAGE_REQUIRED',
    );
    const noMedia = new Resizer({
      name: 'b',
      logger: silent,
      storage: fakeStorage(),
      media: async () => null as never,
    });
    await assert.rejects(
      () => noMedia.ready(),
      (err: unknown) =>
        err instanceof ResizeSetupError && err.code === 'RESIZE_MEDIA_REQUIRED',
    );
  });

  test('sync reads require ready, and lazy setup failures reject the call', async () => {
    const r = new Resizer({
      profiles,
      logger: silent,
      media: fakeMedia(),
      storage: async () => {
        throw new ResizeConfigError('no storage configured', {
          code: 'TEST_NO_STORAGE',
        });
      },
    });
    assert.throws(() => r.read(source(), ['card']), {
      code: 'RESIZE_NOT_READY',
    });
    await assert.rejects(r.readAndQueue(source(), ['card']), {
      code: 'TEST_NO_STORAGE',
    });
    await assert.rejects(r.ensure('m1', ['card'], { mode: 'inline' }), {
      code: 'TEST_NO_STORAGE',
    });
  });
});

describe('ports', () => {
  const silent = { info() {}, warn() {}, error() {} };
  const storage = fakeStorage();
  const locksRequired = (e: unknown) =>
    e instanceof ResizeSetupError &&
    e.code === 'RESIZE_LOCKS_REQUIRED' &&
    /SqsTaskQueue/.test(e.message) &&
    /one gate lock per media, pipeline and queue/.test(e.message) &&
    /FrameworkResizer/.test(e.message) &&
    /mongoParts/.test(e.message);

  test('a missing media store is RESIZE_MEDIA_REQUIRED at construction', () =>
    assert.throws(
      () => new Resizer({ storage } as unknown as ResizerOptions),
      (e: unknown) =>
        e instanceof ResizeSetupError &&
        e.code === 'RESIZE_MEDIA_REQUIRED' &&
        /FrameworkResizer/.test(e.message) &&
        /mongoParts/.test(e.message),
    ));

  test('a lazy media store that returns nothing is RESIZE_MEDIA_REQUIRED at ready()', async () => {
    const r = new Resizer({
      logger: silent,
      storage,
      media: () => undefined as unknown as MediaStore,
    });
    await assert.rejects(
      () => r.ready(),
      (e: unknown) =>
        e instanceof ResizeSetupError && e.code === 'RESIZE_MEDIA_REQUIRED',
    );
  });

  test('verify() warns when upload.maxBytes is above limits.sourceBytes, the limit that wins', async () => {
    const warnings: unknown[] = [];
    const logger = { ...silent, warn: (line: unknown) => warnings.push(line) };
    const over = new Resizer({
      logger,
      storage,
      media: fakeMedia(),
      cleanup: false,
      config: makeImageConfig({
        upload: { maxBytes: 11 },
        limits: { sourceBytes: 10 },
      }),
    });
    await over.verify();
    assert.equal(warnings.length, 1);
    const [line] = warnings;
    assert.match(String(line), /upload\.maxBytes \(11\)/);
    assert.match(String(line), /limits\.sourceBytes \(10\)/);
    assert.match(String(line), /raise limits\.sourceBytes/);
    resetResizerForTests();

    warnings.length = 0;
    const equal = new Resizer({
      logger,
      storage,
      media: fakeMedia(),
      cleanup: false,
      config: makeImageConfig({
        upload: { maxBytes: 10 },
        limits: { sourceBytes: 10 },
      }),
    });
    await equal.verify();
    assert.deepEqual(warnings, []);
    resetResizerForTests();

    const defaults = new Resizer({
      logger,
      storage,
      media: fakeMedia(),
      cleanup: false,
    });
    await defaults.verify();
    assert.deepEqual(warnings, []);
  });

  test('verify() warns once when cleanup is on and the storage has no delete', async () => {
    const warnings: unknown[] = [];
    const logger = { ...silent, warn: (line: unknown) => warnings.push(line) };
    const noDelete = (opts: Partial<ResizerOptions> = {}) =>
      new Resizer({
        logger,
        storage: memoryStorage().storage,
        media: fakeMedia(),
        ...opts,
      });

    const on = noDelete({ cleanup: true });
    await on.verify();
    await on.verify();
    assert.equal(warnings.length, 1);
    const [line] = warnings;
    assert.match(String(line), /has no delete/);
    assert.match(String(line), /cleanup: false/);
    resetResizerForTests();

    warnings.length = 0;
    await noDelete().verify();
    resetResizerForTests();
    await noDelete({ cleanup: false }).verify();
    resetResizerForTests();
    await noDelete({
      config: { ...makeImageConfig(), cleanup: false },
    }).verify();
    resetResizerForTests();
    assert.deepEqual(warnings, []);

    await noDelete({
      cleanup: true,
      config: { ...makeImageConfig(), cleanup: false },
    }).verify();
    assert.equal(warnings.length, 1);
    resetResizerForTests();

    warnings.length = 0;
    await noDelete({
      cleanup: true,
      storage: memoryStorage({ withDelete: true }).storage,
    }).verify();
    assert.deepEqual(warnings, []);
  });

  test('a cleanup that is not a boolean is RESIZE_CONFIG_INVALID, as an option and as a config key', () => {
    const invalidCleanup = (e: unknown) =>
      e instanceof ResizeConfigError &&
      e.code === 'RESIZE_CONFIG_INVALID' &&
      /`cleanup` must be true or false/.test(e.message);
    assert.throws(
      () =>
        new Resizer({
          logger: silent,
          storage,
          media: fakeMedia(),
          cleanup: 'false' as never,
        }),
      invalidCleanup,
    );
    assert.throws(
      () =>
        new Resizer({
          logger: silent,
          storage,
          media: fakeMedia(),
          config: { ...makeImageConfig(), cleanup: 1 as never },
        }),
      invalidCleanup,
    );
    // Neither claimed the name.
    assert.deepEqual(listResizers(), []);
  });

  test('rejects a store lacking atomic writes at startup', async () => {
    const media = { loadMedia: async () => null } as unknown as MediaStore;
    const r = new Resizer({ logger: silent, storage, media });
    await assert.rejects(r.verify(), { code: 'RESIZE_MEDIA_COMMIT_MISSING' });
  });

  test('a task queue with gatesByTask needs no locks; one without is RESIZE_LOCKS_REQUIRED from verify()', async () => {
    const gating = new Resizer({
      logger: silent,
      storage,
      media: fakeMedia(),
      tasks: new MemoryTaskQueue(),
    });
    await gating.verify();
    assert.equal(gating.locks, undefined);
    resetResizerForTests();
    const plain = new Resizer({
      logger: silent,
      storage,
      media: fakeMedia(),
      locks: () => undefined,
      tasks: new PlainTaskQueue(),
    });
    await plain.ready();
    assert.equal(plain.locks, undefined);
    await assert.rejects(() => plain.verify(), locksRequired);
  });

  test('ready() and verify() check the image config before the task queue, and log nothing about the queue', async () => {
    let configReads = 0;
    let timingReads = 0;
    const errors: unknown[][] = [];
    const tasks = new MemoryTaskQueue();
    tasks.getTiming = () => {
      timingReads += 1;
      return { leaseMs: 0 };
    };
    const r = new Resizer({
      logger: {
        info() {},
        warn() {},
        error: (...args: unknown[]) => {
          errors.push(args);
        },
      },
      storage,
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
      config: () => {
        configReads += 1;
        return { ...makeImageConfig(), upload: null } as never;
      },
    });
    const badConfig = (e: unknown) =>
      e instanceof ResizeConfigError &&
      /upload must be an object/.test(e.message);
    await assert.rejects(() => r.ready(), badConfig);
    await assert.rejects(() => r.verify(), badConfig);
    assert.equal(configReads, 2);
    assert.equal(timingReads, 0);
    assert.deepEqual(errors, []);
  });

  test('an inline-only Resizer needs no locks, and has no db', async () => {
    const r = new Resizer({ storage, media: fakeMedia() });
    await r.ready();
    assert.equal(r.locks, undefined);
    assert.equal(r.tasks, undefined);
    assert.equal('db' in r, false);
  });

  test('media, locks and tasks given as objects are exposed as given', () => {
    const media = fakeMedia();
    const locks = memoryLocks();
    const tasks = new MemoryTaskQueue();
    const r = new Resizer({ storage, media, locks, tasks });
    assert.equal(r.media, media);
    assert.equal(r.locks, locks);
    assert.equal(r.tasks, tasks);
  });
});

test('queue timing failures leave reads usable and dispatch recovers on the next request', async () => {
  const tasks = new MemoryTaskQueue();
  let timing = { maxAttempts: 0 };
  tasks.getTiming = () => timing as never;
  const r = new Resizer({
    profiles,
    storage: fakeStorage(),
    media: fakeMedia(),
    tasks,
    logger: { info() {}, warn() {}, error() {} },
  });
  await assert.rejects(r.verify(), ResizeConfigError);
  const { view, results: demand } = await r.readAndQueue(source(), ['card']);
  assert.equal(view[0].status, 'missing');
  assert.equal(demand[0].status, 'unconfirmed');
  assert.equal(tasks.added.length, 0);
  timing = { maxAttempts: 3 };
  await r.verify();
  const next = await r.readAndQueue(source(), ['card']);
  assert.equal(next.results[0].status, 'accepted');
  assert.equal(tasks.added.length, 1);
});

describe('a Resizer on a router', () => {
  const routed = (
    tasks: ResizerOptions['tasks'],
    over: Partial<ResizerOptions> = {},
  ) =>
    new Resizer({
      profiles,
      config: makeImageConfig(),
      logger: { info() {}, warn() {}, error() {} },
      storage: fakeStorage(),
      media: fakeMedia(),
      tasks,
      ...over,
    });
  const cold = {
    id: 'm1',
    original: { storageRef: { key: 'o' }, sourceRevision: 'a' },
    previews: [],
    resizeGenerations: {},
  };
  const locksRequired = (e: unknown) =>
    e instanceof ResizeSetupError && e.code === 'RESIZE_LOCKS_REQUIRED';
  const leaseInvalid = (e: unknown) =>
    e instanceof ResizeConfigError &&
    e.code === 'RESIZE_CONFIG_QUEUE_LEASE_INVALID';

  test("a Resizer with a router builds its Dispatcher without a lock store; verify() checks the lock store only for its own queue's carrier", async () => {
    const memory = new MemoryTaskQueue();
    const plain = new PlainTaskQueue();
    const routes = { default: memory, bulk: plain };
    const own = routed(new RoutingTaskQueue(routes));
    await own.verify();
    const { results: demand } = await own.readAndQueue(cold, ['card']);
    assert.equal(demand[0].status, 'accepted');
    assert.equal(memory.added.length, 1);
    const onPlain = routed(new RoutingTaskQueue(routes), {
      name: 'bulk',
      queueName: 'bulk',
    });
    await assert.rejects(() => onPlain.verify(), locksRequired);
  });

  test("verify() rejects with the unavailable reason of the Resizer's own queue", async () => {
    const tasks = new MemoryTaskQueue({ queues: ['default'] });
    const error = new ResizeSetupError('install @aws-sdk/client-sqs', {
      code: 'RESIZE_PEER_MISSING',
    });
    markUnavailable(tasks, ['bulk'], {
      driver: 'sqs',
      packages: ['@aws-sdk/client-sqs'],
      error,
    });
    const r = routed(tasks, { queueName: 'bulk' });
    await assert.rejects(
      () => r.verify(),
      (e: unknown) => e === error,
    );
  });

  test('verifyServicesOf builds no route and reads no timing; verifyRouteOf builds only the named one', async () => {
    const built: string[] = [];
    const timings: string[] = [];
    const builder = (name: string) => async () => {
      built.push(name);
      return new MemoryTaskQueue();
    };
    const r = routed(
      new RoutingTaskQueue(
        { default: builder('default'), bulk: builder('bulk') },
        {
          getTiming: (queue) => {
            timings.push(queue);
            return undefined;
          },
        },
      ),
    );
    await verifyServicesOf(r);
    assert.deepEqual(built, []);
    assert.deepEqual(timings, []);
    await verifyRouteOf(r, 'bulk');
    assert.deepEqual(built, ['bulk']);
    assert.deepEqual(timings, ['bulk']);
  });

  test('verify() of a router whose own name has invalid timing rejects with RESIZE_CONFIG_QUEUE_LEASE_INVALID; a call on its other name still queues', async () => {
    const bulk = new MemoryTaskQueue();
    const routers = [
      // The invalid timing is the object route's own.
      new RoutingTaskQueue({
        default: new MemoryTaskQueue({ timing: { leaseMs: 0 } }),
        bulk,
      }),
      // A builder route's timing is the router's option.
      new RoutingTaskQueue(
        { default: async () => new MemoryTaskQueue(), bulk },
        {
          getTiming: (queue) =>
            queue === 'default' ? { leaseMs: 0 } : undefined,
        },
      ),
    ];
    for (const [i, router] of routers.entries()) {
      resetResizerForTests();
      const r = routed(router);
      await assert.rejects(() => r.verify(), leaseInvalid);
      const { results: demand } = await r.readAndQueue(cold, ['card'], 'bulk');
      assert.equal(demand[0].status, 'accepted');
      assert.equal(bulk.added.length, i + 1);
    }
  });

  test('a supplied lock store is verified in the shared step, with no task queue and with a plain one, but not with a router', async () => {
    const cases: [string, ResizerOptions['tasks'], boolean][] = [
      ['no task queue', undefined, true],
      ['a plain task queue', new PlainTaskQueue(), true],
      [
        'a router',
        new RoutingTaskQueue({ default: new MemoryTaskQueue() }),
        false,
      ],
    ];
    for (const [label, tasks, verified] of cases) {
      resetResizerForTests();
      let checks = 0;
      const base = memoryLocks();
      const locks: LockStore = {
        acquire: base.acquire,
        extend: base.extend,
        release: base.release,
        verify: async () => {
          checks += 1;
          throw new Error('lock model missing');
        },
      };
      const r = routed(tasks, { locks });
      if (verified) {
        await assert.rejects(() => r.verify(), /lock model missing/, label);
      } else {
        await r.verify();
      }
      assert.equal(checks, verified ? 1 : 0, label);
    }
  });
});

describe('coordination', () => {
  const silent = { info() {}, warn() {}, error() {} };
  const media = () => ({
    id: 'm1',
    original: { storageRef: { key: 'o' }, sourceRevision: 'a' },
    previews: [],
  });
  const invalidCooldown = (e: unknown) =>
    e instanceof ResizeConfigError &&
    e.code === 'RESIZE_CONFIG_COORDINATION_INVALID' &&
    /cooldownMs/.test(e.message);

  test('a bad coordination degrades like a bad queue: ready() resolves, verify() rejects, readAndQueue reports unconfirmed demand', async () => {
    const errors: unknown[][] = [];
    const tasks = new MemoryTaskQueue();
    const r = new Resizer({
      profiles,
      config: makeImageConfig(),
      logger: {
        info() {},
        warn() {},
        error: (...args: unknown[]) => {
          errors.push(args);
        },
      },
      storage: fakeStorage(),
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
      coordination: { cooldownMs: 0 },
    });
    await r.ready();
    await assert.rejects(() => r.verify(), invalidCooldown);
    const { view, results: demand } = await r.readAndQueue(media(), ['card']);
    assert.equal(view[0].status, 'missing');
    assert.equal(demand[0].status, 'unconfirmed');
    assert.equal(tasks.added.length, 0);
    assert.equal(errors.length, 1, 'logged once');
    assert.match(String(errors[0][0]), /cannot use its task queue/);
    assert.ok(invalidCooldown(errors[0][1]));
  });

  test("a gateTtlMs below the task queue's lease is fine (a database queue with a long lease needs no coordination)", async () => {
    const r = new Resizer({
      profiles,
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks: new MemoryTaskQueue({ timing: { leaseMs: 1_200_000 } }),
      coordination: { gateTtlMs: 60_000 },
    });
    await r.verify();
    assert.equal(taskCoordinationOf(r).gateTtlMs, 60_000);
  });

  test('coordination given as a function is read once, when the task queue is set up; an inline-only Resizer never reads it', async () => {
    let reads = 0;
    const r = new Resizer({
      profiles,
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks: new MemoryTaskQueue(),
      coordination: () => {
        reads += 1;
        return { cooldownMs: 30_000 };
      },
    });
    assert.equal(reads, 0);
    await r.ready();
    assert.equal(reads, 1);
    await r.readAndQueue(media(), ['card']);
    await r.readAndQueue(media(), ['card']);
    await r.verify();
    await r.ready();
    assert.equal(reads, 1);
    assert.equal(taskCoordinationOf(r).cooldownMs, 30_000);

    // Invalid, but never read: an inline-only Resizer has no task queue to coordinate.
    let eagerReads = 0;
    const eager = new Resizer({
      profiles,
      name: 'eager',
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      coordination: () => {
        eagerReads += 1;
        return { cooldownMs: 0 };
      },
    });
    await eager.ready();
    await eager.readAndQueue(media(), ['card']);
    await eager.readAndQueue(media(), ['card']);
    await eager.verify();
    assert.equal(eagerReads, 0);
  });

  test('taskCoordinationOf gives the cooldown, the gate TTL and the lock store, or the defaults without a task queue', async () => {
    const locks = memoryLocks();
    const r = new Resizer({
      profiles,
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      locks,
      tasks: new MemoryTaskQueue(),
      coordination: { cooldownMs: 30_000, gateTtlMs: 90_000 },
    });
    assert.throws(
      () => taskCoordinationOf(r),
      (e: unknown) =>
        e instanceof ResizeSetupError && e.code === 'RESIZE_NOT_READY',
    );
    await r.ready();
    const own = taskCoordinationOf(r);
    assert.equal(own.cooldownMs, 30_000);
    assert.equal(own.gateTtlMs, 90_000);
    assert.equal(own.locks, locks);

    const eager = new Resizer({
      profiles,
      name: 'eager',
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      coordination: { cooldownMs: 30_000 },
    });
    await eager.ready();
    assert.deepEqual(taskCoordinationOf(eager), {
      cooldownMs: defaultCoordination.cooldownMs,
      gateTtlMs: defaultCoordination.gateTtlMs,
      locks: undefined,
    });

    // A task queue the Resizer cannot use: the defaults, and its lock store.
    const broken = new Resizer({
      profiles,
      name: 'broken',
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      locks,
      tasks: new MemoryTaskQueue(),
      coordination: { cooldownMs: 0 },
    });
    await broken.ready();
    const fallback = taskCoordinationOf(broken);
    assert.equal(fallback.cooldownMs, defaultCoordination.cooldownMs);
    assert.equal(fallback.gateTtlMs, defaultCoordination.gateTtlMs);
    assert.equal(fallback.locks, locks);
  });
});

describe('queueName', () => {
  const silent = { info() {}, warn() {}, error() {} };
  const queued = (opts: Partial<ResizerOptions> = {}) =>
    new Resizer({
      profiles,
      config: makeImageConfig(),
      logger: silent,
      storage: fakeStorage(),
      media: fakeMedia(),
      tasks: new MemoryTaskQueue(),
      ...opts,
    });
  const cold = {
    id: 'm1',
    original: { storageRef: { key: 'o' }, sourceRevision: 'a' },
    previews: [],
    resizeGenerations: {},
  };

  test('queueName defaults to default and names the queue of every task', async () => {
    const own = new MemoryTaskQueue();
    const plain = queued({ tasks: own });
    assert.equal(plain.queueName, 'default');
    await plain.readAndQueue(cold, ['card']);
    assert.equal(own.added[0].queue, 'default');
    const bulkTasks = new MemoryTaskQueue();
    const bulk = queued({ name: 'b', queueName: 'bulk', tasks: bulkTasks });
    await bulk.readAndQueue(cold, ['card']);
    await bulk.readAndQueue({ ...cold, id: 'm2' }, ['card']);
    assert.deepEqual(
      bulkTasks.added.map((task) => task.queue),
      ['bulk', 'bulk'],
    );
  });

  test('a string queueName is readable at once; a function is read on first use', async () => {
    assert.equal(queued({ queueName: 'bulk' }).queueName, 'bulk');
    let calls = 0;
    const tasks = new MemoryTaskQueue();
    const lazy = queued({
      name: 'lazy',
      tasks,
      queueName: () => {
        calls += 1;
        return 'bulk';
      },
    });
    assert.throws(
      () => lazy.queueName,
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_NOT_READY' &&
        /queueName/.test(err.message),
    );
    assert.equal(calls, 0);
    await lazy.ready();
    assert.equal(lazy.queueName, 'bulk');
    await lazy.readAndQueue(cold, ['card']);
    await lazy.ready();
    assert.equal(calls, 1);
    assert.equal(tasks.added[0].queue, 'bulk');
  });

  test('the old queue option is RESIZE_QUEUE_INVALID naming queueName', () => {
    for (const make of [
      () => queued({ queue: 'bulk' } as never),
      () => new FrameworkResizer({ ...baseOpts(), queue: 'bulk' } as never),
    ]) {
      assert.throws(
        make,
        (err: unknown) =>
          err instanceof ResizeSetupError &&
          err.code === 'RESIZE_QUEUE_INVALID' &&
          /`queue` is now `queueName`/.test(err.message),
      );
    }
    // A rejected construction never claims the name.
    assert.equal(queued().queueName, 'default');
  });

  test('an empty queueName is RESIZE_QUEUE_INVALID', async () => {
    for (const queueName of ['', '  ', 42]) {
      assert.throws(
        () => queued({ queueName } as never),
        (err: unknown) =>
          err instanceof ResizeSetupError &&
          err.code === 'RESIZE_QUEUE_INVALID' &&
          /`queueName` must be a non-empty string/.test(err.message),
      );
    }
    assert.throws(
      () => new FrameworkResizer({ ...baseOpts(), queueName: '' }),
      (err: unknown) =>
        err instanceof ResizeSetupError && err.code === 'RESIZE_QUEUE_INVALID',
    );
    // A function's result is checked on first use: ready() rejects, and the next call asks again.
    let name = '';
    const lazy = queued({ name: 'lazy', queueName: () => name });
    for (const call of [() => lazy.ready(), () => lazy.verify()]) {
      await assert.rejects(
        call,
        (err: unknown) =>
          err instanceof ResizeSetupError &&
          err.code === 'RESIZE_QUEUE_INVALID' &&
          /`queueName` must be a non-empty string/.test(err.message),
      );
    }
    name = 'bulk';
    await lazy.ready();
    assert.equal(lazy.queueName, 'bulk');
  });
});

describe('Resizer registry', () => {
  test('a second Resizer with the same name throws a clear error', () => {
    new FrameworkResizer(baseOpts());
    assert.throws(
      () => new FrameworkResizer(baseOpts()),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_DUPLICATE_RESIZER' &&
        err.message.includes("'default'"),
    );
  });

  test('Resizers with different names coexist and are found by name', () => {
    const media = new FrameworkResizer(baseOpts());
    const listings = new FrameworkResizer({
      ...baseOpts(),
      name: 'listings',
    });
    assert.equal(getResizer(), media);
    assert.equal(getResizer('default'), media);
    assert.equal(getResizer('listings'), listings);
    assert.equal(media.name, 'default');
    assert.equal(listings.name, 'listings');
  });

  test('each Resizer keeps its own config', () => {
    const a = new FrameworkResizer({
      ...baseOpts(),
      config: makeResizeConfig({ upload: { formats: ['webp'] } }),
    });
    const b = new FrameworkResizer({
      ...baseOpts(),
      name: 'b',
      config: makeResizeConfig({ upload: { formats: ['jpeg'] } }),
    });
    assert.deepEqual(a.config.upload.formats, ['webp']);
    assert.deepEqual(b.config.upload.formats, ['jpeg']);
  });

  test('getResizer() names the missing Resizer', () => {
    new FrameworkResizer({ ...baseOpts(), name: 'listings' });
    assert.throws(
      () => getResizer(),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_NO_RESIZER' &&
        err.message.includes("'default'"),
    );
  });

  test('an invalid config throws at construction and does not claim the name', () => {
    assert.throws(
      () =>
        new FrameworkResizer({
          ...baseOpts(),
          config: { mediaModelName: 'File', maxSize: 'big' } as never,
        }),
      (err: unknown) => err instanceof ResizeConfigError,
    );
    assert.doesNotThrow(() => new FrameworkResizer(baseOpts()));
  });

  test('a named Resizer may have a task queue', () => {
    const tasks = new MemoryTaskQueue();
    const listings = new FrameworkResizer({
      ...baseOpts(),
      name: 'listings',
      tasks,
    });
    assert.equal(listings.tasks, tasks);
  });

  test('listResizers() returns every registered Resizer in construction order', () => {
    const a = new FrameworkResizer(baseOpts());
    const b = new FrameworkResizer({ ...baseOpts(), name: 'b' });
    assert.deepEqual(listResizers(), [a, b]);
    resetResizerForTests();
    assert.deepEqual(listResizers(), []);
  });

  test('an empty name is rejected', () => {
    assert.throws(
      () => new FrameworkResizer({ ...baseOpts(), name: '' }),
      (err: unknown) =>
        err instanceof ResizeSetupError && err.code === 'RESIZE_NAME_INVALID',
    );
  });

  test('explicit config, logger and drivers need no framework app', () => {
    resetAppInstance();
    const media = fakeMedia();
    const r = new Resizer({
      storage: fakeStorage(),
      media,
      config: makeImageConfig(),
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.equal(r.name, 'default');
    assert.equal(r.media, media);
    assert.deepEqual(listResizers(), []);
  });

  test('a core Resizer requires a media store but not a task queue; config defaults', () => {
    resetAppInstance();
    const core = { storage: fakeStorage(), media: fakeMedia() };
    const rejects = (opts: unknown, code: string) =>
      assert.throws(
        () => new Resizer(opts as never),
        (err: unknown) => err instanceof ResizeSetupError && err.code === code,
      );
    rejects({ storage: core.storage }, 'RESIZE_MEDIA_REQUIRED');
    // None of the rejected constructions claimed the name; config defaults to the package's.
    const r = new Resizer(core);
    assert.equal(r.logger, console);
    assert.equal(r.tasks, undefined);
    assert.deepEqual(r.config.upload.formats, [
      'jpeg',
      'png',
      'webp',
      'avif',
      'gif',
      'svg',
    ]);
  });

  test('resetResizerForTests() forgets every Resizer', () => {
    const first = new FrameworkResizer(baseOpts());
    new FrameworkResizer({ ...baseOpts(), name: 'listings' });
    resetResizerForTests();
    const second = new FrameworkResizer(baseOpts());
    assert.notEqual(first, second);
    assert.equal(getResizer(), second);
    assert.throws(() => getResizer('listings'), /no Resizer named 'listings'/);
  });

  test('resetResizerForTests() forgets the shared parts', async () => {
    let builds = 0;
    const build = async () => {
      builds += 1;
      return builds;
    };
    assert.equal(await sharedPart('k', build), 1);
    assert.equal(await sharedPart('k', build), 1);
    resetResizerForTests();
    assert.equal(await sharedPart('k', build), 2);
  });
});

// ---------------------------------------------------------------------------
// Typed taps (04 · §9) — HookSignatures infers each tap; runtime behavior unchanged.
// (Type-level enforcement is compile-only; test files are excluded from tsc, so these
//  assert the RUNTIME contract with correctly-typed signatures.)
// ---------------------------------------------------------------------------

describe('metrics', () => {
  test('metrics: the default is a LogMetrics on the Resizer logger; the option wins; resizer.metrics is that sink', async () => {
    const info: unknown[] = [];
    const logger = {
      info: (msg: unknown) => {
        info.push(msg);
      },
      warn() {},
      error() {},
    };
    const byDefault = new Resizer({
      name: 'm1',
      storage: fakeStorage(),
      media: fakeMedia(),
      logger,
    });
    assert.ok(byDefault.metrics instanceof LogMetrics);
    byDefault.metrics.timing('resize.task', 5, { outcome: 'completed' });
    assert.equal(info.length, 1);
    assert.match(
      String(info[0]),
      /^resize: task \? of media \? completed in 5 ms/,
    );

    const sink = recordingMetrics();
    const given = new Resizer({
      name: 'm2',
      storage: fakeStorage(),
      media: fakeMedia(),
      metrics: sink,
      pipelines: { thumbs: {} },
    });
    assert.equal(given.metrics, sink);
    // The bound sink labels every call with the Resizer and its registered pipelines.
    const bound = metricsOf(given);
    bound.count('resize.read', 1, { pipeline: 'thumbs' });
    bound.count('resize.read', 1, { pipeline: 'retired' });
    assert.deepEqual(
      sink.calls.map((call) => [call.labels, call.context]),
      [
        [{ resizer: 'm2', pipeline: 'thumbs' }, {}],
        [{ resizer: 'm2', pipeline: 'unregistered' }, { pipeline: 'retired' }],
      ],
    );
    await bound.flush();
    assert.equal(sink.flushes, 1);
  });

  test('a metrics option without count and timing is RESIZE_METRICS_INVALID, and the name stays free', () => {
    for (const metrics of [{}, { count() {} }, null]) {
      assert.throws(
        () =>
          new Resizer({
            name: 'metered',
            storage: fakeStorage(),
            media: fakeMedia(),
            metrics: metrics as never,
          }),
        (e: unknown) =>
          e instanceof ResizeSetupError &&
          e.code === 'RESIZE_METRICS_INVALID' &&
          e.retryable === false &&
          e.message ===
            'resize: `metrics` must have count() and timing() functions — e.g. new LogMetrics(logger) or new NoopMetrics()',
      );
    }
    const r = new Resizer({
      register: true,
      name: 'metered',
      storage: fakeStorage(),
      media: fakeMedia(),
      metrics: new NoopMetrics(),
    });
    assert.equal(getResizer('metered'), r);
  });

  test('50 sync reads emit a single summary', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const info: string[] = [];
    const r = new Resizer({
      profiles,
      media: fakeMedia(),
      storage: fakeStorage(),
      logger: {
        info(msg) {
          info.push(String(msg));
        },
        warn() {},
        error() {},
      },
    });
    await r.ready();
    for (let i = 0; i < 50; i++) {
      assert.equal(r.read(source(), ['card'])[0].status, 'missing');
    }
    assert.equal(info.length, 0);
    t.mock.timers.tick(60000);
    assert.equal(info.length, 1);
    assert.match(info[0], /reads 50/);
  });
});
