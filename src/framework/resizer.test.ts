import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { afterEach, describe, mock, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import sharp from 'sharp';
import defaultResizeConfig from '../config/resize.ts';
import type { ResizeMetrics } from '../contracts/metrics.ts';
import type { ResizeStorage } from '../contracts/storage.ts';
import { LocalFsStorage } from '../drivers/fs.ts';
import { MongoTaskQueue } from '../drivers/mongo/taskQueue.ts';
import { S3Storage } from '../drivers/s3.ts';
import { SqsTaskQueue } from '../drivers/sqs.ts';
import { ResizeConfigError, ResizeSetupError } from '../errors.ts';
import { LogMetrics, NoopMetrics } from '../metrics.ts';
import { resetResizerForTests, taskCoordinationOf } from '../resizer.ts';
import {
  docMedia,
  fakeMedia,
  MemoryTaskQueue,
  memoryLocks,
  memoryStorageDriver,
  PlainTaskQueue,
} from '../testHelpers/fakes.ts';
import { makeResizeConfig } from '../testHelpers/resizeConfig.ts';
import { timingOf } from '../timing.ts';
import type { QueueConfig } from '../types.d.ts';
import { flushAtShutdown } from './app.ts';
import { FrameworkLockStore } from './locks.ts';
import { FrameworkMediaStore } from './media.ts';
import { FrameworkResizer } from './resizer.ts';

const storage: ResizeStorage = {
  download: async () => Buffer.alloc(0),
  upload: async ({ key }) => ({ key }),
  publicUrl: () => '',
};

const localStorage = {
  driver: 'local' as const,
  rootDir: './var/media',
  publicBaseUrl: '/media',
};

// The queue the scaffold defines: one database queue named 'default'.
const databaseQueues = { default: { driver: 'database' as const } };

const OVERRIDE = '(or its resize.<NODE_ENV>.ts override)';

const profiles = {
  card: {
    mode: 'cover',
    width: 10,
    height: 10,
    formats: ['webp'],
  },
} as const;
const withOriginal = () => ({
  id: 'm1',
  original: { storageRef: { key: 'k' } },
});

function installApp(configs: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const logger: Record<string, (...a: unknown[]) => void> = {
    info() {},
    warn() {},
    error() {},
  };
  const events = { emit() {} };
  setAppInstance({
    getConfig: (name: string) => configs[name] ?? makeResizeConfig(),
    getModel: (name: string) => {
      asked.push(name);
      return { findById: async () => null };
    },
    logger,
    events,
  } as never);
  return { asked, logger, events };
}

const configError =
  (code: string, ...parts: string[]) =>
  (err: unknown) =>
    err instanceof ResizeConfigError &&
    err.code === code &&
    parts.every((part) => err.message.includes(part));

afterEach(() => {
  resetResizerForTests();
  resetAppInstance();
});

test('fills config, logger and the media store from the app; an inline-only Resizer has no lock store', async () => {
  const { asked, logger } = installApp();
  const seen: unknown[] = [];
  logger.info = (msg: unknown) => {
    seen.push(msg);
  };
  const r = new FrameworkResizer({ storage });
  r.logger.info('hello');
  assert.deepEqual(seen, ['hello']); // the app logger, resolved at call time
  assert.deepEqual(r.config.upload.formats, defaultResizeConfig.upload.formats);
  assert.ok(r.media instanceof FrameworkMediaStore);
  await r.ready();
  assert.equal(r.tasks, undefined); // no `queues`: inline only
  assert.equal(r.locks, undefined);
  await r.media.loadMedia('m1');
  assert.deepEqual(asked, ['File']);
});

test('the default sink of a FrameworkResizer writes no debug lines', () => {
  const { logger } = installApp();
  const debug: unknown[] = [];
  logger.debug = (msg: unknown) => {
    debug.push(msg);
  };
  const r = new FrameworkResizer({ storage });
  assert.ok(r.metrics instanceof LogMetrics);
  r.metrics.count('x', 1);
  assert.deepEqual(debug, []);
  // Asked for, they go through the app logger.
  resetResizerForTests();
  const verbose = new FrameworkResizer({
    storage,
    metrics: new LogMetrics(r.logger, { debug: true }),
  });
  verbose.metrics.count('x', 1);
  assert.equal(debug.length, 1);
  assert.ok(String(debug[0]).startsWith('resize metric x 1'), String(debug[0]));
  // The host's sink wins.
  resetResizerForTests();
  const sink = new NoopMetrics();
  assert.equal(
    new FrameworkResizer({ storage, profiles, metrics: sink }).metrics,
    sink,
  );
});

describe('flushAtShutdown', () => {
  // An app whose event bus is a real EventEmitter. As in the framework, a listener added first
  // closes the logger on `shutdown`: a line written after it runs is lost.
  function installBus() {
    const events = new EventEmitter();
    const order: string[] = [];
    let closed = false;
    events.on('shutdown', () => {
      closed = true;
      order.push('logger closed');
    });
    setAppInstance({
      getConfig: () => makeResizeConfig(),
      getModel: () => ({ findById: async () => null }),
      logger: {
        info(msg: unknown) {
          if (!closed) {
            order.push(String(msg));
          }
        },
        warn() {},
        error() {},
      },
      events,
    } as never);
    return { events, order };
  }

  const withSink = (over: Partial<ResizeMetrics> = {}) => ({
    flushed: 0,
    count() {},
    timing() {},
    flush() {
      this.flushed += 1;
    },
    ...over,
  });

  test('flushAtShutdown writes the open window on the shutdown event', () => {
    const { events, order } = installBus();
    const r = new FrameworkResizer({ storage });
    flushAtShutdown(r.metrics);
    r.metrics.count('resize.read', 1, { outcome: 'ready' });
    events.emit('shutdown');
    assert.equal(order.length, 2);
    assert.match(order[0], /over \d+ s: reads 1 \(ready 1\)/);
    assert.equal(order[1], 'logger closed');
  });

  test('a second shutdown writes nothing', () => {
    const { events } = installBus();
    const sink = withSink();
    flushAtShutdown(sink);
    events.emit('shutdown');
    events.emit('shutdown');
    assert.equal(sink.flushed, 1);
  });

  test('a flush that throws or rejects does not escape', async () => {
    const { events } = installBus();
    const after = withSink();
    const unhandled = mock.fn();
    process.on('unhandledRejection', unhandled);
    try {
      flushAtShutdown(
        withSink({
          flush() {
            throw new Error('flush down');
          },
        }),
      );
      flushAtShutdown(
        withSink({
          flush: async () => Promise.reject(new Error('flush down')),
        }),
      );
      flushAtShutdown(after);
      assert.doesNotThrow(() => events.emit('shutdown'));
      await nextTurn();
      assert.equal(after.flushed, 1);
      assert.equal(unhandled.mock.callCount(), 0);
    } finally {
      process.removeListener('unhandledRejection', unhandled);
    }
  });

  test('a bus without prependOnceListener is ignored', () => {
    installApp();
    assert.doesNotThrow(() => flushAtShutdown(withSink()));
  });

  test('a sink shared by two Resizers is flushed once', async () => {
    const { events } = installBus();
    const sink = withSink();
    const a = new FrameworkResizer({ storage, profiles, metrics: sink });
    const b = new FrameworkResizer({ name: 'b', storage, metrics: sink });
    await a.ready();
    await b.ready();
    events.emit('shutdown');
    assert.equal(sink.flushed, 1);
  });

  test('twenty sinks add one listener: no MaxListenersExceededWarning', () => {
    const { events } = installBus();
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => warnings.push(warning);
    process.on('warning', onWarning);
    const before = events.listenerCount('shutdown');
    try {
      const sinks = Array.from({ length: 20 }, () => withSink());
      for (const sink of sinks) {
        flushAtShutdown(sink);
      }
      assert.equal(events.listenerCount('shutdown'), before + 1);
      events.emit('shutdown');
      assert.deepEqual(
        sinks.map((sink) => sink.flushed),
        sinks.map(() => 1),
      );
      assert.deepEqual(warnings, []);
    } finally {
      process.removeListener('warning', onWarning);
    }
  });

  test('a sink registered after a shutdown gets a new listener', () => {
    const { events } = installBus();
    const first = withSink();
    flushAtShutdown(first);
    events.emit('shutdown');
    const second = withSink();
    flushAtShutdown(second);
    events.emit('shutdown');
    assert.equal(first.flushed, 1);
    assert.equal(second.flushed, 1);
  });

  test('a first call with no events on the app still works', async () => {
    setAppInstance({
      getConfig: () => makeResizeConfig(),
      getModel: () => ({ findById: async () => null }),
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    const r = new FrameworkResizer({ storage, profiles });
    await r.ready();
    assert.equal(r.read(withOriginal(), ['card']).length, 1);
  });

  test('a first call with no app at all still works', async () => {
    const r = new FrameworkResizer({
      storage,
      media: fakeMedia(),
      config: makeResizeConfig(),
      tasks: false,
      logger: { info() {}, warn() {}, error() {} },
      metrics: withSink(),
    });
    await r.ready();
    assert.equal(r.tasks, undefined);
  });

  test('resizer.metrics stays the object the host passed', async () => {
    installBus();
    const sink = withSink();
    const r = new FrameworkResizer({ storage, profiles, metrics: sink });
    await r.ready();
    assert.equal(r.metrics, sink);
  });

  test('the first ensure() and the first readAndQueue() both register the flush', async () => {
    for (const call of [
      (r: FrameworkResizer) => r.ensure('m1', [], { mode: 'inline' }),
      (r: FrameworkResizer) => r.readAndQueue(withOriginal(), []),
    ]) {
      resetResizerForTests();
      resetAppInstance();
      const { events } = installBus();
      const sink = withSink();
      const before = events.listenerCount('shutdown');
      const r = new FrameworkResizer({ storage, profiles, metrics: sink });
      // Nothing is registered until the first call, so importing src/resizer.ts stays free.
      assert.equal(events.listenerCount('shutdown'), before);
      await call(r);
      assert.equal(events.listenerCount('shutdown'), before + 1);
      events.emit('shutdown');
      assert.equal(sink.flushed, 1);
    }
  });
});

for (const option of ['engine', 'decoders']) {
  test(`a \`${option}\` key in a config file is refused by verify(), naming the option`, async () => {
    installApp({
      resize: { ...makeResizeConfig({ storage: localStorage }), [option]: [] },
    });
    await assert.rejects(
      new FrameworkResizer().verify(),
      configError(
        'RESIZE_CONFIG_INVALID',
        `\`${option}\` is not a config key`,
        `new FrameworkResizer({ ${option} })`,
      ),
    );
  });
}

test('FrameworkResizer passes the engine option to the Resizer', () => {
  installApp();
  assert.throws(() => new FrameworkResizer({ storage, engine: {} as never }), {
    code: 'RESIZE_ENGINE_INVALID',
  });
});

test('a FrameworkResizer rejects metrics: null as new Resizer does; only undefined means the default', () => {
  installApp();
  assert.throws(
    () => new FrameworkResizer({ storage, metrics: null as never }),
    (e: unknown) =>
      e instanceof ResizeSetupError &&
      e.code === 'RESIZE_METRICS_INVALID' &&
      e.retryable === false,
  );
  // The name stays free, and an undefined option is the default.
  const r = new FrameworkResizer({ storage, metrics: undefined });
  assert.ok(r.metrics instanceof LogMetrics);
});

test('storage comes from the config file: local', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: { ...localStorage, privateRootDir: './var/originals' },
    }),
  });
  const r = new FrameworkResizer();
  assert.throws(
    () => r.storage,
    (err: unknown) =>
      err instanceof ResizeSetupError && err.code === 'RESIZE_NOT_READY',
  );
  await r.ready();
  assert.ok(r.storage instanceof LocalFsStorage);
  assert.equal(
    r.storage.publicUrl({ path: 'a/b.webp', visibility: 'public' }),
    '/media/a/b.webp',
  );
});

test('storage comes from the config file: s3, imported only when selected', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: {
        driver: 's3',
        bucketPublic: 'cdn',
        bucketPrivate: 'originals',
        publicBaseUrl: 'https://cdn.example.com',
        region: 'eu-west-1',
      },
    }),
  });
  const r = new FrameworkResizer();
  await r.ready();
  assert.ok(r.storage instanceof S3Storage);
  assert.equal(
    r.storage.publicUrl({ bucket: 'cdn', key: 'p/x.webp' }),
    'https://cdn.example.com/p/x.webp',
  );
});

test("an environment file's driver switch does not pass the other driver's keys", async () => {
  // What the framework produces when resize.production.ts sets an s3 storage over a local one.
  installApp({
    resize: makeResizeConfig({
      storage: {
        ...localStorage,
        driver: 's3',
        bucketPublic: 'cdn',
        publicBaseUrl: 'https://cdn.example.com',
      } as never,
    }),
  });
  const r = new FrameworkResizer();
  await r.ready();
  assert.ok(r.storage instanceof S3Storage);
  assert.equal(
    r.storage.publicUrl({ bucket: 'cdn', key: 'x.webp' }),
    'https://cdn.example.com/x.webp',
  );
});

test('a missing storage section is a config error at verify(), and readAndQueue()', async () => {
  const { logger } = installApp();
  const errors: unknown[][] = [];
  logger.error = (...args: unknown[]) => {
    errors.push(args);
  };
  const r = new FrameworkResizer();
  await assert.rejects(
    () => r.verify(),
    (err: unknown) =>
      err instanceof ResizeConfigError &&
      err.code === 'RESIZE_CONFIG_STORAGE_MISSING' &&
      err.message.includes('src/config/resize.ts'),
  );
  await assert.rejects(
    () => r.readAndQueue(withOriginal(), ['card']),
    (err: unknown) =>
      err instanceof ResizeConfigError &&
      err.code === 'RESIZE_CONFIG_STORAGE_MISSING',
  );
});

test("a 'database' queue uses the app's ResizeTask queue and no lock store, so verify() needs no framework Lock model", async () => {
  const asked: string[] = [];
  setAppInstance({
    getConfig: () =>
      makeResizeConfig({
        storage: localStorage,
        queue: 'default',
        queues: databaseQueues,
      }),
    getModel: (name: string) => {
      asked.push(name);
      return name === 'Lock' ? undefined : { findById: async () => null };
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  const r = new FrameworkResizer();
  await r.verify();
  assert.ok(r.tasks instanceof MongoTaskQueue);
  const second = new FrameworkResizer({ name: 'second' });
  await second.ready();
  assert.equal(r.tasks, second.tasks);
  assert.equal(r.locks, undefined);
  assert.equal(asked.includes('Lock'), false);
});

test("an 'sqs' queue takes its gate locks in the framework Lock model, which verify() requires", async () => {
  const calls: unknown[][] = [];
  let lockModel: unknown;
  setAppInstance({
    getConfig: () =>
      makeResizeConfig({
        storage: localStorage,
        queues: {
          default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' },
        },
      }),
    getModel: (name: string) => {
      if (name !== 'Lock') {
        return { findById: async () => null };
      }
      return lockModel;
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  const r = new FrameworkResizer();
  await r.ready();
  assert.ok(r.tasks instanceof SqsTaskQueue);
  assert.ok(r.locks instanceof FrameworkLockStore);
  await assert.rejects(
    () => r.verify(),
    (err: unknown) =>
      err instanceof ResizeSetupError &&
      err.code === 'RESIZE_MONGO_MODEL_MISSING',
  );
  // With the Lock model registered, the gate locks go through its collection.
  lockModel = {
    collection: {
      findOneAndUpdate: async (
        filter: { _id: string },
        update: { $set: { owner: string } },
        options: { upsert: boolean },
      ) => {
        calls.push(['upsert', filter._id, update.$set.owner, options]);
        return null;
      },
      updateOne: async () => ({ matchedCount: 0 }),
      deleteOne: async (filter: object) => {
        calls.push(['delete', filter]);
        return { deletedCount: 1 };
      },
    },
  };
  assert.equal(await r.locks.acquire('gate', 'A', 1001), true);
  assert.equal(await r.locks.release('gate', 'A'), true);
  assert.deepEqual(calls, [
    ['upsert', 'gate', 'A', { upsert: true }],
    ['delete', { _id: 'gate', owner: 'A' }],
  ]);
});

test('the tasks and locks parts share one queue build; a failed build is retried by the next call', async () => {
  // The file names a queue resize.ts does not define yet, so the first build rejects.
  const file = makeResizeConfig({
    storage: localStorage,
    queue: 'bulk',
    queues: databaseQueues,
  });
  installApp({ resize: file });
  const r = new FrameworkResizer();
  await assert.rejects(
    () => r.ready(),
    configError('RESIZE_CONFIG_QUEUE_UNKNOWN', "queues to 'bulk'"),
  );
  // What app.updateConfig() does: a new value assigned into the same object.
  Object.assign(file, {
    queues: { ...databaseQueues, bulk: { driver: 'database' } },
  });
  await r.ready();
  assert.ok(r.tasks instanceof MongoTaskQueue);
  assert.equal(r.queueName, 'bulk');
  assert.equal(r.locks, undefined);
});

test('a task queue passed in code gets the framework lock store only when it has no gatesByTask', () => {
  installApp();
  assert.equal(
    new FrameworkResizer({ storage, tasks: new MemoryTaskQueue() }).locks,
    undefined,
  );
  assert.ok(
    new FrameworkResizer({
      name: 'plain',
      storage,
      tasks: new PlainTaskQueue(),
    }).locks instanceof FrameworkLockStore,
  );
});

test("a 'database' entry's timing fills the defaults", async () => {
  installApp({
    // A resize.ts with only the process-wide sections, beside another Resizer's file.
    resize: {
      queues: {
        default: { driver: 'database', leaseMs: 1234, idlePollMs: 50 },
      },
    },
    resizeListings: makeResizeConfig({ storage: localStorage }),
  });
  const r = new FrameworkResizer({ configName: 'resizeListings' });
  await r.ready();
  assert.ok(r.tasks instanceof MongoTaskQueue);
  assert.equal(timingOf(r.tasks, 'default').leaseMs, 1234);
  assert.equal(timingOf(r.tasks, 'default').idlePollMs, 50);
  assert.equal(timingOf(r.tasks, 'default').maxAttempts, 5);
});

test("'sqs' entries build one SqsTaskQueue with their URLs, and each name keeps its timing", async () => {
  const connection = {
    deadLetterQueueUrl: 'https://sqs.example/dead',
    region: 'eu-west-1',
  };
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: {
        default: {
          driver: 'sqs',
          queueUrl: 'https://sqs.example/resize',
          maxAttempts: 3,
          ...connection,
        },
        bulk: {
          driver: 'sqs',
          queueUrl: 'https://sqs.example/bulk',
          ...connection,
        },
      },
    }),
  });
  const r = new FrameworkResizer();
  await r.ready();
  assert.ok(r.tasks instanceof SqsTaskQueue);
  assert.equal(r.tasks.servesQueue('default'), true);
  assert.equal(r.tasks.servesQueue('bulk'), true);
  assert.equal(r.tasks.servesQueue('other'), false);
  assert.equal(timingOf(r.tasks, 'default').maxAttempts, 3);
  assert.equal(timingOf(r.tasks, 'bulk').maxAttempts, 5);
  assert.ok(r.locks instanceof FrameworkLockStore); // locks stay in the framework Lock model
});

test('invalid storage or queues sections are config errors', async () => {
  for (const [override, message] of [
    [{ storage: { driver: 'ftp' } }, /storage.*'local' or 's3'/],
    [
      { queues: { default: { driver: 'redis' } } },
      /queues\.default.*'database' or 'sqs'/,
    ],
    [{ queues: { default: { driver: 'sqs' } } }, /queueUrl.*required/],
  ] as const) {
    installApp({ resize: { ...makeResizeConfig(), ...override } });
    const r = new FrameworkResizer({ storage });
    await assert.rejects(
      () => r.verify(),
      (err: unknown) =>
        err instanceof ResizeConfigError &&
        err.code === 'RESIZE_CONFIG_INVALID' &&
        message.test(err.message),
    );
    resetResizerForTests();
    resetAppInstance();
  }
});

test("a config file's cleanup reaches the Resizer config", async () => {
  installApp({ resize: { ...makeResizeConfig(), cleanup: false } });
  const resizer = new FrameworkResizer({ storage });
  await resizer.ready();
  assert.equal(resizer.config.cleanup, false);
});

test('configName selects the config file, including its media model', async () => {
  const { asked } = installApp({
    resizeListings: makeResizeConfig({
      upload: { formats: ['webp'] },
      mediaModelName: 'Photo',
    }),
  });
  const listings = new FrameworkResizer({
    name: 'listings',
    configName: 'resizeListings',
    storage,
  });
  const media = new FrameworkResizer({ storage });
  assert.deepEqual(listings.config.upload.formats, ['webp']);
  assert.deepEqual(
    media.config.upload.formats,
    defaultResizeConfig.upload.formats,
  );
  await listings.media.loadMedia('m1');
  await media.media.loadMedia('m2');
  assert.deepEqual(asked, ['Photo', 'File']);
});

test('explicit options win over the config file', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queue: 'default',
      queues: databaseQueues,
    }),
  });
  const logger = { info() {}, warn() {}, error() {} };
  const media = fakeMedia();
  const locks = memoryLocks();
  const tasks = new MemoryTaskQueue();
  const config = makeResizeConfig({ upload: { formats: ['avif'] } });
  const r = new FrameworkResizer({
    storage,
    tasks,
    config,
    logger,
    media,
    locks,
  });
  assert.deepEqual(r.config.upload.formats, ['avif']);
  assert.deepEqual(r.config.encode, config.encode);
  assert.notStrictEqual(r.config.encode, config.encode);
  assert.equal(r.logger, logger);
  assert.equal(r.media, media);
  assert.equal(r.locks, locks);
  assert.equal(r.storage, storage);
  assert.equal(r.tasks, tasks);
});

test('tasks: false is inline only, even when resize.ts defines queues', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queue: 'default',
      queues: databaseQueues,
    }),
  });
  const r = new FrameworkResizer({ tasks: false });
  await r.ready();
  assert.equal(r.tasks, undefined);
});

test('tasks: false builds no lock store, so verify() needs no framework Lock model', async () => {
  const asked: string[] = [];
  setAppInstance({
    getConfig: () =>
      makeResizeConfig({
        storage: localStorage,
        queue: 'default',
        queues: databaseQueues,
      }),
    getModel: (name: string) => {
      asked.push(name);
      return name === 'Lock' ? undefined : { findById: async () => null };
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  const r = new FrameworkResizer({ tasks: false });
  await r.verify();
  assert.equal(r.locks, undefined);
  assert.deepEqual(asked, ['File']);
  // A lock store given in code is kept.
  const locks = memoryLocks();
  assert.equal(
    new FrameworkResizer({ name: 'b', tasks: false, locks }).locks,
    locks,
  );
});

test("an explicit config names its queue; the queue's timing comes from resize.ts", async () => {
  installApp({
    resize: { queues: { bulk: { driver: 'database', leaseMs: 4000 } } },
  });
  const r = new FrameworkResizer({
    config: makeResizeConfig({ storage: localStorage, queue: 'bulk' }),
  });
  await r.ready();
  assert.ok(r.tasks instanceof MongoTaskQueue);
  assert.equal(r.queueName, 'bulk');
  assert.equal(timingOf(r.tasks, 'bulk').leaseMs, 4000);
});

test("resize.ts's coordination reaches every Resizer; the option wins", async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queue: 'default',
      queues: databaseQueues,
      coordination: { cooldownMs: 1234 },
    }),
    resizeListings: makeResizeConfig({ storage: localStorage }),
  });
  const fromFile = new FrameworkResizer();
  const listings = new FrameworkResizer({
    name: 'listings',
    configName: 'resizeListings',
  });
  const own = new FrameworkResizer({
    name: 'own',
    tasks: new MemoryTaskQueue(),
  });
  const fromOption = new FrameworkResizer({
    name: 'option',
    coordination: { cooldownMs: 99 },
  });
  for (const [resizer, cooldownMs] of [
    [fromFile, 1234],
    [listings, 1234],
    [own, 1234],
    [fromOption, 99],
  ] as const) {
    await resizer.ready();
    assert.equal(
      taskCoordinationOf(resizer).cooldownMs,
      cooldownMs,
      resizer.name,
    );
  }
  // An explicit config is a per-Resizer config: it cannot carry the section.
  assert.throws(
    () =>
      new FrameworkResizer({
        name: 'explicit',
        config: makeResizeConfig({
          storage: localStorage,
          coordination: { cooldownMs: 77 },
        }) as never,
      }),
    configError(
      'RESIZE_CONFIG_INVALID',
      '`coordination` in the config passed to new FrameworkResizer() is process-wide',
    ),
  );
});

test("resize.ts's coordination: null is validated, not read as the defaults", async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: databaseQueues,
      coordination: null as never,
    }),
  });
  const r = new FrameworkResizer();
  await assert.rejects(
    () => r.verify(),
    (err: unknown) =>
      err instanceof ResizeConfigError &&
      err.code === 'RESIZE_CONFIG_COORDINATION_INVALID' &&
      /got null/.test(err.message),
  );
});

test('a broken config file fails as itself, before the task queue is set up: nothing is logged about the queue', async () => {
  const { logger } = installApp({
    resize: makeResizeConfig({
      mediaModelName: '',
      storage: localStorage,
      queue: 'default',
      queues: databaseQueues,
    }),
  });
  const errors: unknown[][] = [];
  logger.error = (...args: unknown[]) => {
    errors.push(args);
  };
  const r = new FrameworkResizer({
    storage,
    tasks: new MemoryTaskQueue(),
  });
  const mediaModelMissing = (err: unknown) =>
    err instanceof ResizeConfigError &&
    err.code === 'RESIZE_CONFIG_MEDIA_MODEL_MISSING';
  await assert.rejects(() => r.ready(), mediaModelMissing);
  await assert.rejects(() => r.verify(), mediaModelMissing);
  assert.deepEqual(
    errors.filter((args) => /task queue/.test(String(args[0]))),
    [],
  );
});

test('a core MongoTaskQueue needs one model, and the core validates its timing', () => {
  for (const opts of [{}, { model: {}, getModel: () => ({}) }]) {
    assert.throws(
      () => new MongoTaskQueue(opts as never),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_MONGO_MODEL_REQUIRED',
    );
  }
  // Queue timing is validated by the core on first use, not at construction.
  assert.throws(
    () =>
      timingOf(
        new MongoTaskQueue({ model: {}, timing: { leaseMs: 0 } }),
        'default',
      ),
    (err: unknown) =>
      err instanceof ResizeConfigError &&
      err.code === 'RESIZE_CONFIG_QUEUE_LEASE_INVALID',
  );
  const t = new MongoTaskQueue({ model: {} });
  assert.equal(timingOf(t, 'default').leaseMs, 60_000);
  assert.equal(timingOf(t, 'default').maxAttempts, 5);
});

test('nothing is read from the app until first use', async () => {
  resetAppInstance();
  const r = new FrameworkResizer(); // no app yet: must not throw
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: { default: { driver: 'database', leaseMs: 4321 } },
    }),
  });
  await r.ready();
  assert.ok(r.tasks);
  assert.equal(timingOf(r.tasks, 'default').leaseMs, 4321);
});

test('undefined values from getTiming never override the defaults', () => {
  const t = new MongoTaskQueue({
    model: {},
    getTiming: () => ({ leaseMs: undefined, maxAttempts: 7 }),
  });
  assert.equal(timingOf(t, 'default').leaseMs, 60_000);
  assert.equal(timingOf(t, 'default').maxAttempts, 7);
});

test('verify() fails at boot when the ResizeTask model is not registered', async () => {
  const t = new MongoTaskQueue({ getModel: () => undefined });
  await assert.rejects(
    t.verify(),
    (err: unknown) =>
      err instanceof ResizeSetupError &&
      err.code === 'RESIZE_MONGO_MODEL_MISSING',
  );
  // Through the framework: verify() at boot catches a missing src/models/ResizeTask.ts.
  setAppInstance({
    getConfig: () =>
      makeResizeConfig({
        storage: localStorage,
        queues: databaseQueues,
      }),
    getModel: (name: string) =>
      name === 'ResizeTask' ? false : { findById: async () => null },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  const r = new FrameworkResizer();
  await assert.rejects(
    () => r.verify(),
    (err: unknown) =>
      err instanceof ResizeSetupError &&
      err.code === 'RESIZE_MONGO_MODEL_MISSING',
  );
});

test('verify() fails when the task queue does not serve the Resizer queueName', async () => {
  installApp();
  const tasks = new MemoryTaskQueue();
  Object.assign(tasks, { servesQueue: (queue: string) => queue === 'default' });
  const r = new FrameworkResizer({
    storage,
    queueName: 'bulk',
    tasks,
  });
  await assert.rejects(
    () => r.verify(),
    (err: unknown) =>
      err instanceof ResizeSetupError &&
      err.code === 'RESIZE_QUEUE_NOT_SERVED' &&
      /'bulk' \(its `queueName`\)/.test(err.message),
  );
});

test('ensure rejects invalid configuration', async () => {
  installApp({ resize: { mediaModelName: 'File', upload: null } });
  const r = new FrameworkResizer({
    storage,
    profiles,
    tasks: new MemoryTaskQueue(),
  });
  await assert.rejects(
    r.ensure('m1', ['card'], { mode: 'queue' }),
    ResizeConfigError,
  );
});

// --- named queues in src/config/resize.ts: one task queue per backend, routed by name -------

test('two Resizers on two database queue names share one task queue; each name keeps its timing and lane', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: {
        default: { driver: 'database' },
        bulk: { driver: 'database', leaseMs: 30_000 },
      },
    }),
    listings: makeResizeConfig({ storage: localStorage, queue: 'bulk' }),
  });
  const a = new FrameworkResizer();
  const b = new FrameworkResizer({ name: 'listings', configName: 'listings' });
  await a.ready();
  await b.ready();
  assert.ok(a.tasks instanceof MongoTaskQueue);
  assert.equal(a.tasks, b.tasks);
  assert.notEqual(a.media, b.media); // each Resizer keeps its own media model and config
  assert.equal(a.queueName, 'default');
  assert.equal(b.queueName, 'bulk');
  assert.equal(a.tasks.servesQueue('default'), true);
  assert.equal(a.tasks.servesQueue('bulk'), true);
  assert.equal(a.tasks.servesQueue('nope'), false);
  assert.equal(timingOf(a.tasks, 'bulk').leaseMs, 30_000);
  assert.equal(timingOf(a.tasks, 'default').leaseMs, 60_000);
  await a.verify();
  await b.verify();
});

test('readAndQueue naming a queue that `queues` does not define reports RESIZE_QUEUE_NOT_SERVED and touches no queue', async () => {
  const { asked } = installApp({
    resize: makeResizeConfig({ storage: localStorage, queues: databaseQueues }),
  });
  const resizer = new FrameworkResizer({ profiles });
  const { results: demand } = await resizer.readAndQueue(
    {
      id: 'm1',
      original: { storageRef: 'key', sourceRevision: 'a' },
      previews: [],
      resizeGenerations: {},
    },
    ['card'],
    'bulk',
  );
  assert.deepEqual(demand, [
    {
      profile: 'card',
      format: 'webp',
      status: 'unconfirmed',
      reason: 'RESIZE_QUEUE_NOT_SERVED',
      retryable: false,
    },
  ]);
  assert.ok(resizer.tasks instanceof MongoTaskQueue);
  assert.equal(asked.includes('ResizeTask'), false);
});

test("a file without queue uses 'default'; without a 'default' entry that is RESIZE_CONFIG_QUEUE_UNKNOWN", async () => {
  installApp({
    resize: makeResizeConfig({ storage: localStorage, queues: databaseQueues }),
    resizeListings: makeResizeConfig({ storage: localStorage, queue: 'nope' }),
  });
  const r = new FrameworkResizer();
  await r.ready();
  assert.equal(r.queueName, 'default');
  assert.ok(r.tasks instanceof MongoTaskQueue);
  const listings = new FrameworkResizer({
    name: 'listings',
    configName: 'resizeListings',
  });
  await assert.rejects(
    () => listings.ready(),
    configError(
      'RESIZE_CONFIG_QUEUE_UNKNOWN',
      "resize config: Resizer 'listings' queues to 'nope', which `queues` in src/config/resize.ts does not define — add queues.nope, set `queue` to a defined name, or queue: false for inline only",
    ),
  );
  // A name from the `queueName` option: the fix names the option (it wins over the file).
  const byOption = new FrameworkResizer({
    name: 'byOption',
    queueName: 'nope',
  });
  await assert.rejects(
    () => byOption.ready(),
    configError(
      'RESIZE_CONFIG_QUEUE_UNKNOWN',
      "resize config: Resizer 'byOption' queues to 'nope', which `queues` in src/config/resize.ts does not define — add queues.nope, set `queueName` to a defined name, or pass tasks: false for inline only",
    ),
  );
  resetResizerForTests();
  resetAppInstance();

  const { logger } = installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: { bulk: { driver: 'database' } },
    }),
  });
  logger.error = () => {};
  const implied = new FrameworkResizer();
  await assert.rejects(
    () => implied.verify(),
    configError(
      'RESIZE_CONFIG_QUEUE_UNKNOWN',
      `resize config: Resizer 'default' queues to 'default' (the default when src/config/resize.ts ${OVERRIDE} sets no \`queue\`), which \`queues\` in src/config/resize.ts does not define — add queues.default, set \`queue\` to a defined name, or queue: false for inline only`,
    ),
  );
  await assert.rejects(
    implied.readAndQueue(withOriginal(), ['card']),
    ResizeConfigError,
  );
});

test('a queues entry set to undefined (an environment file removing it) is not defined: a Resizer naming it is RESIZE_CONFIG_QUEUE_UNKNOWN', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: { ...databaseQueues, bulk: undefined },
    }),
    resizeBulk: makeResizeConfig({ storage: localStorage, queue: 'bulk' }),
  });
  const r = new FrameworkResizer();
  await r.ready();
  assert.equal(r.queueName, 'default');
  const bulk = new FrameworkResizer({ name: 'bulk', configName: 'resizeBulk' });
  await assert.rejects(
    () => bulk.ready(),
    configError(
      'RESIZE_CONFIG_QUEUE_UNKNOWN',
      "Resizer 'bulk' queues to 'bulk', which `queues` in src/config/resize.ts does not define",
    ),
  );
});

test('without queues a Resizer is inline only; queue: false is inline only beside queues', async () => {
  installApp({ resize: makeResizeConfig({ storage: localStorage }) });
  const none = new FrameworkResizer();
  await none.verify();
  assert.equal(none.tasks, undefined);
  assert.equal(none.locks, undefined);
  assert.equal(none.queueName, 'default');
  resetResizerForTests();
  resetAppInstance();

  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queue: false,
      queues: databaseQueues,
    }),
    resizeListings: makeResizeConfig({ storage: localStorage }),
  });
  const off = new FrameworkResizer();
  await off.verify();
  assert.equal(off.tasks, undefined);
  assert.equal(off.locks, undefined);
  assert.equal(off.queueName, 'default');
  // queue: false belongs to its own file: a Resizer whose file sets no queue still queues.
  const listings = new FrameworkResizer({
    name: 'listings',
    configName: 'resizeListings',
  });
  await listings.verify();
  assert.ok(listings.tasks instanceof MongoTaskQueue);
});

test('tasks from code never choose a lane from queues: an undefined queue name in the file is no error', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queue: 'nope',
      queues: databaseQueues,
    }),
  });
  const tasks = new MemoryTaskQueue();
  const own = new FrameworkResizer({ tasks });
  await own.verify();
  assert.equal(own.queueName, 'nope');
  assert.equal(own.tasks, tasks);
  const eager = new FrameworkResizer({ name: 'eager', tasks: false });
  await eager.verify();
  assert.equal(eager.queueName, 'nope');
  assert.equal(eager.tasks, undefined);
  resetResizerForTests();
  resetAppInstance();

  // No resize.ts is needed: the lane comes from code, and a missing file has no coordination.
  installApp({
    resize: {},
    resizeListings: makeResizeConfig({ storage: localStorage }),
  });
  const listings = new FrameworkResizer({
    name: 'listings',
    configName: 'resizeListings',
    tasks: new MemoryTaskQueue(),
  });
  await listings.verify();
  assert.equal(listings.queueName, 'default');
  resetResizerForTests();
  resetAppInstance();

  // A present resize.ts is validated as a whole whenever it is read (Ruling S2b-6): the
  // coordination comes from the same file, so a broken queues section still fails verify().
  // Only with the coordination from code too is the process-wide part never read.
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queue: false,
      queues: { default: { driver: 'redis' } } as never,
    }),
  });
  const broken = new FrameworkResizer({ tasks: new MemoryTaskQueue() });
  await assert.rejects(
    broken.verify(),
    configError(
      'RESIZE_CONFIG_INVALID',
      '`queues.default` in src/config/resize.ts',
    ),
  );
  const coded = new FrameworkResizer({
    name: 'coded',
    tasks: new MemoryTaskQueue(),
    coordination: {},
  });
  await coded.verify();
  assert.equal(coded.queueName, 'default');
});

test('with tasks in code, a broken process section is the degraded mode: stored previews are served, nothing is queued, inline generation and invalidation work, queue demand is unconfirmed', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      worker: { sharpConcurrency: 0 },
    }),
  });
  const red = await sharp({
    create: { width: 32, height: 32, channels: 3, background: '#f00' },
  })
    .png()
    .toBuffer();
  const tasks = new MemoryTaskQueue();
  const media = {
    id: 'm1',
    original: {
      storageRef: 'source',
      sourceRevision: 'a',
      format: 'png',
      width: 32,
      height: 32,
    },
    previews: [],
  };
  const store = docMedia(new Map([['m1', media]]));
  const r = new FrameworkResizer({
    profiles: {
      ...profiles,
      large: { mode: 'inside', width: 20, formats: ['webp'] },
    },
    storage: {
      download: async () => red,
      upload: async ({ key }) => ({ key }),
      publicUrl: () => '/picture',
    },
    media: store,
    tasks,
  });
  const [created] = (await r.ensure('m1', ['card'], { mode: 'inline' }))
    .results;
  assert.equal(created.status, 'created');
  const { view, results: demand } = await r.readAndQueue(media, [
    'card',
    'large',
  ]);
  assert.deepEqual(
    view.map((v) => v.status),
    ['ready', 'missing'],
  );
  assert.equal(demand[1].status, 'unconfirmed');
  assert.equal(demand[1].retryable, false);
  assert.deepEqual(tasks.added, []);
  assert.deepEqual(await r.invalidate({ mediaId: 'm1' }), [
    created.preview.storageRef,
  ]);
  assert.deepEqual(media.previews, []);

  await assert.rejects(
    r.verify(),
    configError('RESIZE_CONFIG_INVALID', 'worker'),
  );
});

test('a queueName option is readable before first use; a name from the file is RESIZE_NOT_READY until then', async () => {
  resetAppInstance();
  const byOption = new FrameworkResizer({ queueName: 'bulk' });
  assert.equal(byOption.queueName, 'bulk'); // no app yet
  const byFile = new FrameworkResizer({ name: 'file' });
  assert.throws(
    () => byFile.queueName,
    (err: unknown) =>
      err instanceof ResizeSetupError && err.code === 'RESIZE_NOT_READY',
  );
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queue: 'bulk',
      queues: { ...databaseQueues, bulk: { driver: 'database' } },
    }),
  });
  await byFile.ready();
  assert.equal(byFile.queueName, 'bulk');
  await byOption.ready();
  assert.equal(byOption.queueName, 'bulk');
  assert.equal(byOption.tasks, byFile.tasks);
});

test('every SQS entry is on one SqsTaskQueue that all FrameworkResizers share, whatever its dead-letter queue and long poll', async () => {
  const connection = {
    driver: 'sqs' as const,
    region: 'eu-west-1',
    deadLetterQueueUrl: 'https://sqs.example/dead',
  };
  const queues: Record<string, QueueConfig> = {
    default: { ...connection, queueUrl: 'https://sqs.example/resize' },
    bulk: {
      ...connection,
      queueUrl: 'https://sqs.example/bulk',
      waitTimeSeconds: 3,
    },
    audit: {
      ...connection,
      queueUrl: 'https://sqs.example/audit',
      deadLetterQueueUrl: 'https://sqs.example/dead-audit',
    },
  };
  installApp({
    resize: makeResizeConfig({ storage: localStorage, queues }),
    resizeBulk: makeResizeConfig({ storage: localStorage, queue: 'bulk' }),
    resizeAudit: makeResizeConfig({ storage: localStorage, queue: 'audit' }),
  });
  const media = new FrameworkResizer();
  const bulk = new FrameworkResizer({ name: 'bulk', configName: 'resizeBulk' });
  const audit = new FrameworkResizer({
    name: 'audit',
    configName: 'resizeAudit',
  });
  await Promise.all([media, bulk, audit].map((r) => r.ready()));
  assert.ok(media.tasks instanceof SqsTaskQueue);
  assert.equal(bulk.tasks, media.tasks);
  assert.equal(audit.tasks, media.tasks);
  for (const name of Object.keys(queues)) {
    assert.equal(media.tasks.servesQueue(name), true, name);
  }
  assert.equal(media.tasks.servesQueue('other'), false);
});

test('a task queue whose build failed is built again on the next call, and then shared', async (t) => {
  const { fromConfig } = SqsTaskQueue;
  let builds = 0;
  t.mock.method(SqsTaskQueue, 'fromConfig', ((entries, ctx) => {
    builds += 1;
    if (builds === 1) {
      throw Object.assign(new Error('the first build fails'), {
        code: 'ERR_TEST_TRANSIENT',
      });
    }
    return fromConfig(entries, ctx);
  }) as typeof fromConfig);
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: {
        default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' },
      },
    }),
  });
  const resizer = new FrameworkResizer();
  await assert.rejects(resizer.ready(), { code: 'ERR_TEST_TRANSIENT' });
  await resizer.ready();
  // A build that succeeded is kept: another Resizer shares it.
  const other = new FrameworkResizer({ name: 'other' });
  await other.ready();
  assert.equal(builds, 2);
  assert.ok(resizer.tasks instanceof SqsTaskQueue);
  assert.equal(other.tasks, resizer.tasks);
});

test('resetResizerForTests forgets the shared task queue', async () => {
  const queues = (maxAttempts: number) => ({
    default: { driver: 'database' as const, maxAttempts },
    bulk: { driver: 'database' as const },
  });
  const file = makeResizeConfig({ storage: localStorage, queues: queues(3) });
  installApp({
    resize: file,
    resizeBulk: makeResizeConfig({ storage: localStorage, queue: 'bulk' }),
  });
  const first = new FrameworkResizer();
  const firstBulk = new FrameworkResizer({
    name: 'bulk',
    configName: 'resizeBulk',
  });
  await Promise.all([first.ready(), firstBulk.ready()]);
  assert.ok(first.tasks);
  assert.equal(firstBulk.tasks, first.tasks);
  assert.equal(timingOf(first.tasks, 'default').maxAttempts, 3);

  resetResizerForTests();
  // The same app with a changed file: the task queue is a new object built from it.
  Object.assign(file, { queues: queues(4) });
  const next = new FrameworkResizer();
  const nextBulk = new FrameworkResizer({
    name: 'bulk',
    configName: 'resizeBulk',
  });
  await Promise.all([next.ready(), nextBulk.ready()]);
  assert.ok(next.tasks);
  assert.notEqual(next.tasks, first.tasks);
  assert.equal(nextBulk.tasks, next.tasks);
  assert.equal(timingOf(next.tasks, 'default').maxAttempts, 4);
});

// --- the factory under the adapter: host drivers and the merged config ----------------------

test('`queues` on two drivers in src/config/resize.ts is RESIZE_CONFIG_INVALID naming both entries', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: {
        default: { driver: 'database' },
        bulk: { driver: 'sqs', queueUrl: 'https://sqs.example/bulk' },
      },
    }),
  });
  await assert.rejects(
    new FrameworkResizer().verify(),
    configError(
      'RESIZE_CONFIG_INVALID',
      `\`queues.default\` (driver 'database') and \`queues.bulk\` (driver 'sqs') in src/config/resize.ts ${OVERRIDE} name two drivers — every queue of a process uses one driver`,
    ),
  );
});

test('an SQS entry without its queueUrl in src/config/resize.ts is RESIZE_CONFIG_INVALID', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: { default: { driver: 'sqs' } } as never,
    }),
  });
  await assert.rejects(
    new FrameworkResizer().verify(),
    configError('RESIZE_CONFIG_INVALID', '`queues.default.queueUrl`'),
  );
});

test('a `drivers` key other than storage is RESIZE_DRIVER_INVALID from the constructor, and the name stays free', () => {
  installApp();
  for (const kind of ['queue', 'database']) {
    assert.throws(
      () =>
        new FrameworkResizer({
          drivers: { [kind]: { own: { fromConfig() {} } } } as never,
        }),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_DRIVER_INVALID' &&
        err.message.includes(
          `\`drivers.${kind}\` is not a driver kind — \`drivers\` holds storage drivers only`,
        ),
    );
  }
  assert.equal(new FrameworkResizer({ storage }).name, 'default');
});

test('a custom storage driver named in the config file', async () => {
  installApp({
    resize: makeResizeConfig({
      storage: { driver: 'gcs', bucket: 'b' } as never,
    }),
  });
  const gcs = memoryStorageDriver();
  const r = new FrameworkResizer({ drivers: { storage: { gcs } } });
  await r.ready();
  assert.equal(gcs.built.length, 1);
  assert.equal(r.storage, gcs.built[0]);
  // Without it registered, the name is refused, listing the registered ones.
  const unregistered = new FrameworkResizer({ name: 'unregistered' });
  await assert.rejects(
    unregistered.verify(),
    configError(
      'RESIZE_CONFIG_INVALID',
      `\`storage\` in src/config/resize.ts ${OVERRIDE} needs driver 'local' or 's3'`,
    ),
  );
});

test('an unregistered storage driver in the `config` option throws at construction, as in rc.2, even with every part in code', () => {
  installApp();
  const config = makeResizeConfig({ storage: { driver: 'gcs' } as never });
  const unregistered = configError(
    'RESIZE_CONFIG_INVALID',
    "resize config: `storage` in the config passed to new FrameworkResizer() needs driver 'local' or 's3'",
  );
  assert.throws(() => new FrameworkResizer({ config }), unregistered);
  assert.throws(
    () =>
      new FrameworkResizer({
        config,
        storage,
        tasks: new MemoryTaskQueue(),
        queueName: 'default',
      }),
    unregistered,
  );
  // The name stays free.
  assert.equal(new FrameworkResizer({ storage }).name, 'default');
});

test('a partial config file is merged over the package defaults; complete settings are detached snapshots', async () => {
  const complete = makeResizeConfig({ storage: localStorage });
  installApp({
    resize: { mediaModelName: 'File', storage: localStorage },
    resizeComplete: complete,
    resizeWebp: {
      mediaModelName: 'File',
      storage: localStorage,
      encode: { formats: { webp: {} } },
    },
  });
  const partial = new FrameworkResizer();
  assert.deepEqual(partial.config, defaultResizeConfig);
  const whole = new FrameworkResizer({
    name: 'complete',
    configName: 'resizeComplete',
  });
  assert.deepEqual(whole.config.upload, complete.upload);
  assert.deepEqual(whole.config.encode, complete.encode);
  assert.deepEqual(whole.config.limits, complete.limits);
  assert.notStrictEqual(whole.config.encode, complete.encode);
  assert.ok(Object.isFrozen(whole.config.encode));
  // `encode.formats` replaces as a whole: a per-call jpeg is not configured.
  const webp = new FrameworkResizer({
    name: 'webp',
    profiles: { card: { ...profiles.card, formats: ['jpeg'] } },
    configName: 'resizeWebp',
    tasks: new MemoryTaskQueue(),
  });
  assert.deepEqual(
    webp.config.encode.sharpen,
    defaultResizeConfig.encode.sharpen,
  );
  await assert.rejects(webp.ready(), { code: 'RESIZE_CONFIG_FORMATS_INVALID' });
});

test('resizer.media is readable before first use, as before', async () => {
  resetAppInstance();
  const r = new FrameworkResizer();
  assert.ok(r.media instanceof FrameworkMediaStore);
  const explicit = new FrameworkResizer({
    name: 'explicit',
    config: makeResizeConfig({ mediaModelName: 'Photo' }),
  });
  assert.ok(explicit.media instanceof FrameworkMediaStore);
  // A lock store computed from a task queue in code is readable at once too.
  const plain = new FrameworkResizer({
    name: 'plain',
    tasks: new PlainTaskQueue(),
  });
  assert.ok(plain.locks instanceof FrameworkLockStore);
  const { asked } = installApp();
  await explicit.media.loadMedia('m1');
  await r.media.loadMedia('m2');
  assert.deepEqual(asked, ['Photo', 'File']);
});

test('two FrameworkResizers share one task queue, built once with the app logger', async (t) => {
  const { logger: app } = installApp({
    resize: makeResizeConfig({
      storage: localStorage,
      queues: {
        default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' },
      },
    }),
    resizeB: makeResizeConfig({ storage: localStorage }),
  });
  const appWarnings: unknown[] = [];
  app.warn = (msg: unknown) => {
    appWarnings.push(msg);
  };
  const ownWarnings: unknown[] = [];
  const { fromConfig } = SqsTaskQueue;
  const built = t.mock.method(SqsTaskQueue, 'fromConfig', ((entries, ctx) => {
    ctx.logger.warn('built');
    return fromConfig(entries, ctx);
  }) as typeof fromConfig);
  const a = new FrameworkResizer({
    logger: {
      info() {},
      warn: (msg: unknown) => {
        ownWarnings.push(msg);
      },
      error() {},
    },
  });
  const b = new FrameworkResizer({ name: 'b', configName: 'resizeB' });
  await a.ready();
  await b.ready();
  assert.ok(a.tasks instanceof SqsTaskQueue);
  assert.equal(b.tasks, a.tasks);
  assert.equal(built.mock.callCount(), 1);
  assert.deepEqual(appWarnings, ['built']);
  assert.deepEqual(ownWarnings, []);
});
