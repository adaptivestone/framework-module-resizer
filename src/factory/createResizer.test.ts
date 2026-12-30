// createResizer: one config object (or a function returning it) builds a whole Resizer. The tests
// register an in-memory storage driver and replace what the `database` section and SQS `queues`
// build with fakes (src/testHelpers/fakes.ts): database parts whose task queue gates by task, and
// a plain task queue of the SQS shape.
import assert from 'node:assert/strict';
import { afterEach, type TestContext, test } from 'node:test';
import sharp from 'sharp';
import defaultResizeConfig from '../config/resize.ts';
import { MongoDatabase } from '../drivers/mongo/database.ts';
import { SqsTaskQueue } from '../drivers/sqs.ts';
import {
  ResizeConfigError,
  type ResizeError,
  ResizeSetupError,
} from '../errors.ts';
import { LogMetrics } from '../metrics.ts';
import {
  getResizer,
  metricsOf,
  Resizer,
  resetResizerForTests,
  sharedPart,
} from '../resizer.ts';
import {
  docMedia,
  type FakeDatabaseParts,
  fakeDatabaseParts,
  fakeMedia,
  MemoryTaskQueue,
  memoryStorage,
  memoryStorageDriver,
  PlainTaskQueue,
  recordingMetrics,
  silentLogger,
} from '../testHelpers/fakes.ts';
import { workUntil } from '../testHelpers/work.ts';
import type { MediaLike } from '../types.d.ts';
import {
  buildLazyResizer,
  type ConfigSource,
  configuredOptions,
  createResizer,
  type ProcessSections,
} from './createResizer.ts';
import { resolveQueueEntries } from './queues.ts';

const WHERE = 'the config passed to createResizer()';
const profiles = {
  thumb: {
    mode: 'cover',
    width: 16,
    height: 16,
    formats: ['webp'],
  },
} as const;
const png = await sharp({
  create: { width: 64, height: 48, channels: 3, background: '#3366cc' },
})
  .png()
  .toBuffer();

afterEach(resetResizerForTests);

// A `database` section. No test opens a connection: fakeDatabase() builds its parts.
const DATABASE = { driver: 'mongo', connection: {}, mediaModel: {} } as never;

/**
 * For this test the `database` section builds fakeDatabaseParts() over docMedia(docs); each parts
 * object it built is kept in `built`.
 */
function fakeDatabase(t: TestContext): {
  docs: Map<string, MediaLike>;
  built: FakeDatabaseParts[];
} {
  const docs = new Map<string, MediaLike>();
  const built: FakeDatabaseParts[] = [];
  t.mock.method(MongoDatabase, 'fromConfig', () => {
    const parts = fakeDatabaseParts(docMedia(docs));
    built.push(parts);
    return parts;
  });
  return { docs, built };
}

/** For this test SQS `queues` build a PlainTaskQueue of their names, kept in the result. */
function fakeSqs(t: TestContext): PlainTaskQueue[] {
  const built: PlainTaskQueue[] = [];
  t.mock.method(SqsTaskQueue, 'fromConfig', ((entries) => {
    const tasks = new PlainTaskQueue({
      queues: entries.map((entry) => entry.name),
      queueTiming: Object.fromEntries(
        entries.map((entry) => [entry.name, entry.timing]),
      ),
    });
    built.push(tasks);
    return tasks as never;
  }) as typeof SqsTaskQueue.fromConfig);
  return built;
}

/** An error of `Class` with `code`, whose message holds every one of `parts`. */
const fails =
  (Class: typeof ResizeError, code: string, ...parts: Array<string | RegExp>) =>
  (err: unknown) => {
    assert.ok(err instanceof Class, String(err));
    assert.equal((err as ResizeError).code, code, String(err));
    for (const part of parts) {
      if (typeof part === 'string') {
        assert.ok(
          (err as Error).message.includes(part),
          `${(err as Error).message} should include ${part}`,
        );
      } else {
        assert.match((err as Error).message, part);
      }
    }
    return true;
  };

/** Upload the test image and keep its media document in `docs`. */
async function storedMedia(
  resizer: Resizer,
  docs: Map<string, MediaLike>,
  id = 'm1',
): Promise<MediaLike> {
  const original = await resizer.uploadOriginal({
    body: png,
    visibility: 'private',
  });
  const media: MediaLike = { id, original, previews: [] };
  docs.set(id, media);
  return media;
}

test('a config object and one call: a storage driver registered by name and the database section run upload, lazy dispatch, the worker and read', async (t) => {
  const memory = memoryStorageDriver();
  const fake = fakeDatabase(t);
  const resizer = await createResizer(
    {
      storage: { driver: 'memory' },
      database: DATABASE,
      queues: { default: { driver: 'database', idlePollMs: 5 } },
    },
    { drivers: { storage: { memory } }, profiles, logger: silentLogger },
  );
  assert.throws(() => getResizer(), { code: 'RESIZE_NO_RESIZER' });
  assert.equal(memory.built.length, 1);
  assert.equal(fake.built.length, 1);
  const media = await storedMedia(resizer, fake.docs);
  assert.strictEqual(resizer.storage, memory.built[0]);
  assert.strictEqual(resizer.media, fake.built[0].media);
  assert.strictEqual(resizer.tasks, fake.built[0].built[0]);
  assert.equal(resizer.queueName, 'default');

  const {
    results: [warm],
  } = await resizer.readAndQueue(media, ['thumb']);
  assert.equal(warm.status, 'accepted');
  await workUntil(
    { resizers: [resizer], logger: silentLogger },
    () => (media.previews?.length ?? 0) === 1,
  );
  assert.equal(resizer.read(media, ['thumb'])[0].status, 'ready');
  assert.equal(memory.built.length, 1);
  assert.equal(fake.built.length, 1);
});

for (const option of ['decoders']) {
  test(`a \`${option}\` key in the config is refused, naming the option`, () => {
    assert.throws(
      () =>
        buildLazyResizer(
          {
            [option]: [],
            storage: { driver: 'memory' },
            database: DATABASE,
          } as never,
          { drivers: { storage: { memory: memoryStorageDriver() } } },
        ),
      (err: ResizeError) => {
        assert.ok(err instanceof ResizeConfigError);
        assert.equal(err.code, 'RESIZE_CONFIG_INVALID');
        assert.ok(err.message.includes(`\`${option}\` is not a config key`));
        return true;
      },
    );
  });
}

test('a removed option is refused, not ignored', () => {
  for (const option of ['engine']) {
    assert.throws(
      () =>
        buildLazyResizer(
          { storage: { driver: 'memory' }, database: DATABASE },
          {
            drivers: { storage: { memory: memoryStorageDriver() } },
            [option]: {},
          },
        ),
      {
        code: 'RESIZE_CONFIG_INVALID',
        message: `resize: the \`${option}\` option was removed — see UPGRADING.md`,
      },
    );
  }
});

test("a queue named '__proto__' is served like any other name", async (t) => {
  const fake = fakeDatabase(t);
  const resizer = buildLazyResizer(
    {
      ...JSON.parse(
        '{"storage":{"driver":"memory"},"queues":{"default":{"driver":"database"},"__proto__":{"driver":"database"}}}',
      ),
      database: DATABASE,
    },
    {
      drivers: { storage: { memory: memoryStorageDriver() } },
      logger: silentLogger,
    },
  );
  // No ready() before it: the getter builds the task queue.
  assert.strictEqual(resizer.tasks, fake.built[0].built[0]);
  assert.deepEqual(fake.built[0].taskQueueCalls[0].queues, [
    'default',
    '__proto__',
  ]);
  assert.equal(resizer.tasks?.servesQueue?.('__proto__'), true);
  assert.equal(resizer.tasks?.servesQueue?.('default'), true);
});

test("database queues get no lock store; SQS queues are one task queue with the database parts' lock store", async (t) => {
  const fake = fakeDatabase(t);
  const sqs = fakeSqs(t);
  const base = { storage: { driver: 'memory' }, database: DATABASE } as const;
  const drivers = () => ({ storage: { memory: memoryStorageDriver() } });
  const single = buildLazyResizer(
    { ...base, queues: { default: { driver: 'database' } } },
    { drivers: drivers(), logger: silentLogger },
  );
  assert.ok(single.tasks instanceof MemoryTaskQueue);
  assert.equal(single.locks, undefined);

  // Every SQS name is on one task queue, which takes the parts' lock store for its gate locks.
  const onSqs = buildLazyResizer(
    {
      ...base,
      queues: {
        default: { driver: 'sqs', queueUrl: 'https://sqs.example/a' },
        bulk: { driver: 'sqs', queueUrl: 'https://sqs.example/b' },
      },
    },
    { name: 'sqs', drivers: drivers(), profiles, logger: silentLogger },
  );
  await onSqs.ready();
  assert.equal(sqs.length, 1);
  assert.strictEqual(onSqs.tasks, sqs[0]);
  assert.strictEqual(onSqs.locks, fake.built[1].locks);
  const media = await storedMedia(onSqs, fake.docs);
  const {
    results: [onBulk],
  } = await onSqs.readAndQueue(media, ['thumb'], 'bulk');
  assert.equal(onBulk.status, 'accepted');
  assert.equal(sqs[0].rows[0].task.queue, 'bulk');
  assert.equal(sqs.length, 1);

  // So does a task queue given in code, unless it gates by task.
  const given = buildLazyResizer(base, {
    name: 'given',
    drivers: drivers(),
    tasks: new PlainTaskQueue(),
    logger: silentLogger,
  });
  assert.strictEqual(given.locks, fake.built[2].locks);
  const gated = buildLazyResizer(base, {
    name: 'gated',
    drivers: drivers(),
    tasks: new MemoryTaskQueue(),
    logger: silentLogger,
  });
  assert.equal(gated.locks, undefined);
});

test('a function config reads its database section on first use and runs upload, enqueue and the worker', async (t) => {
  const fake = fakeDatabase(t);
  let reads = 0;
  const resizer = buildLazyResizer(
    () => {
      reads += 1;
      return {
        concurrency: 2,
        storage: { driver: 'memory' },
        database: DATABASE,
        queues: { default: { driver: 'database', idlePollMs: 5 } },
      };
    },
    {
      drivers: { storage: { memory: memoryStorageDriver() } },
      profiles,
      logger: silentLogger,
    },
  );
  assert.equal(reads, 0);
  assert.equal(fake.built.length, 0);
  const media = await storedMedia(resizer, fake.docs);
  assert.equal(fake.built.length, 1);
  assert.equal(resizer.config.concurrency, 2);
  const {
    results: [warm],
  } = await resizer.readAndQueue(media, ['thumb']);
  assert.equal(warm.status, 'accepted');
  await workUntil(
    { resizers: [resizer], logger: silentLogger },
    () => (media.previews?.length ?? 0) === 1,
  );
  assert.equal(resizer.read(media, ['thumb'])[0].status, 'ready');
  // The function is read once, and its value kept.
  assert.equal(reads, 1);
});

test('image settings merge over the package defaults', async () => {
  const drivers = { storage: { memory: memoryStorageDriver() } };
  const resizer = buildLazyResizer(
    { limits: { sourcePixels: 1000 } },
    { drivers, storage: memoryStorage().storage, media: fakeMedia() },
  );
  // An object config is merged and validated at construction.
  assert.deepEqual(resizer.config.limits, {
    ...defaultResizeConfig.limits,
    sourcePixels: 1000,
  });
  assert.deepEqual(resizer.config.encode, defaultResizeConfig.encode);
  const lazy = buildLazyResizer(() => ({ concurrency: 3 }), {
    name: 'lazy',
    storage: memoryStorage().storage,
    media: fakeMedia(),
  });
  await lazy.ready();
  assert.equal(lazy.config.concurrency, 3);
  assert.deepEqual(lazy.config.limits, defaultResizeConfig.limits);
  // A wrong image setting fails at construction for an object config.
  assert.throws(
    () =>
      buildLazyResizer({ concurrency: 0 }, { name: 'bad', media: fakeMedia() }),
    (err: unknown) =>
      err instanceof ResizeConfigError && err.code === 'RESIZE_CONFIG_INVALID',
  );
  assert.throws(
    () => buildLazyResizer('x' as never, { name: 'bad', media: fakeMedia() }),
    fails(ResizeConfigError, 'RESIZE_CONFIG_INVALID', WHERE, 'an object'),
  );
});

test('cleanup in a createResizer config reaches the Resizer config', () => {
  const resizer = buildLazyResizer(
    { cleanup: false },
    { storage: memoryStorage().storage, media: fakeMedia() },
  );
  assert.equal(resizer.config.cleanup, false);
});

test('coordination: undefined takes the defaults; null is RESIZE_CONFIG_COORDINATION_INVALID from verify() and readAndQueue()', async (t) => {
  const fake = fakeDatabase(t);
  const drivers = () => ({ storage: { memory: memoryStorageDriver() } });
  const config = {
    storage: { driver: 'memory' },
    database: DATABASE,
    queues: { default: { driver: 'database' } },
  } as const;
  const defaults = buildLazyResizer(config, {
    drivers: drivers(),
    logger: silentLogger,
  });
  await defaults.verify();
  const resizer = buildLazyResizer(
    { ...config, coordination: null as never },
    { name: 'nulled', drivers: drivers(), profiles, logger: silentLogger },
  );
  await assert.rejects(
    resizer.verify(),
    fails(ResizeConfigError, 'RESIZE_CONFIG_COORDINATION_INVALID'),
  );
  const media = await storedMedia(resizer, fake.docs);
  const {
    results: [warm],
  } = await resizer.readAndQueue(media, ['thumb']);
  assert.equal(warm.status, 'unconfirmed');
  assert.equal(warm.retryable, false);
  assert.equal(warm.reason, 'RESIZE_CONFIG_COORDINATION_INVALID');
  // A coordination option wins over the config.
  const given = buildLazyResizer(
    { ...config, coordination: null as never },
    {
      name: 'given',
      drivers: drivers(),
      coordination: { cooldownMs: 1000 },
      logger: silentLogger,
    },
  );
  await given.verify();
});

test('lanes: no queue is default when queues exist; an unknown name is RESIZE_CONFIG_QUEUE_UNKNOWN; false is eager; a queue object is RESIZE_CONFIG_INVALID', async (t) => {
  fakeDatabase(t);
  const drivers = () => ({ storage: { memory: memoryStorageDriver() } });
  const base = {
    storage: { driver: 'memory' },
    database: DATABASE,
    queues: {
      default: { driver: 'database' },
      bulk: { driver: 'database' },
    },
  } as const;
  const implied = buildLazyResizer(base, { drivers: drivers() });
  await implied.ready();
  assert.equal(implied.queueName, 'default');
  assert.ok(implied.tasks);

  const bulk = buildLazyResizer(
    { ...base, queue: 'bulk' },
    { name: 'bulk', drivers: drivers() },
  );
  await bulk.ready();
  assert.equal(bulk.queueName, 'bulk');

  const unknown = buildLazyResizer(
    { ...base, queue: 'nope' },
    { name: 'unknown', drivers: drivers() },
  );
  await assert.rejects(
    unknown.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_QUEUE_UNKNOWN',
      "Resizer 'unknown' queues to 'nope', which `queues` in the config passed to createResizer() does not define",
      'set `queue` to a defined name, or queue: false for inline only',
    ),
  );
  const noDefault = buildLazyResizer(
    { ...base, queues: { bulk: { driver: 'database' } } },
    { name: 'noDefault', drivers: drivers() },
  );
  await assert.rejects(
    noDefault.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_QUEUE_UNKNOWN',
      `(the default when ${WHERE} sets no \`queue\`)`,
    ),
  );

  const eager = buildLazyResizer(
    { ...base, queue: false },
    { name: 'eager', drivers: drivers() },
  );
  await eager.ready();
  assert.equal(eager.tasks, undefined);
  const noQueues = buildLazyResizer(
    { storage: base.storage, database: base.database },
    { name: 'noQueues', drivers: drivers() },
  );
  await noQueues.ready();
  assert.equal(noQueues.tasks, undefined);
  assert.equal(noQueues.queueName, 'default');

  const old = buildLazyResizer(
    { ...base, queue: { driver: 'database' } as never },
    { name: 'old', drivers: drivers() },
  );
  await assert.rejects(
    old.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_INVALID',
      `\`queue\` in ${WHERE} must be a queue name`,
    ),
  );
  const blank = buildLazyResizer(
    { ...base, queue: ' ' },
    { name: 'blank', drivers: drivers() },
  );
  await assert.rejects(
    blank.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_INVALID',
      `\`queue\` in ${WHERE} must be a queue name`,
    ),
  );
});

test('an unregistered storage driver, and a queue or database driver that is not built in, are RESIZE_CONFIG_INVALID on setup and first use', async () => {
  const unregistered = fails(
    ResizeConfigError,
    'RESIZE_CONFIG_INVALID',
    `resize config: \`storage\` in ${WHERE} needs driver 'local', 's3' or 'memory'`,
  );
  const drivers = { storage: { memory: memoryStorageDriver() } };
  // A config object is checked at construction, even with every part given in code; the name
  // stays free.
  assert.throws(
    () =>
      buildLazyResizer(
        { storage: { driver: 'gcs' } as never },
        { drivers, media: fakeMedia(), logger: silentLogger },
      ),
    unregistered,
  );
  assert.throws(
    () =>
      buildLazyResizer(
        { storage: { driver: 'gcs' } as never },
        {
          drivers,
          storage: memoryStorage().storage,
          media: fakeMedia(),
          tasks: new MemoryTaskQueue(),
          queueName: 'default',
          logger: silentLogger,
        },
      ),
    unregistered,
  );
  // A config function is read on first use.
  const resizer = buildLazyResizer(
    () => ({ storage: { driver: 'gcs' } as never }),
    { drivers, media: fakeMedia(), profiles, logger: silentLogger },
  );
  await assert.rejects(resizer.ready(), unregistered);
  const media: MediaLike = {
    id: 'm1',
    original: { storageRef: { key: 'k' }, format: 'png' },
  } as MediaLike;
  await assert.rejects(resizer.readAndQueue(media, ['thumb']), unregistered);
  // A queue entry names 'database' or 'sqs': a config object is refused at construction, a
  // config function on first use.
  const queues = {
    queues: { default: { driver: 'database' }, bulk: { driver: 'redis' } },
  } as never;
  const parts = {
    storage: memoryStorage().storage,
    media: fakeMedia(),
    logger: silentLogger,
  };
  const otherQueueDriver = fails(
    ResizeConfigError,
    'RESIZE_CONFIG_INVALID',
    `resize config: \`queues.bulk\` in ${WHERE} needs driver 'database' or 'sqs'`,
  );
  assert.throws(() => buildLazyResizer(queues, parts), otherQueueDriver);
  const queued = buildLazyResizer(() => queues, { name: 'queued', ...parts });
  await assert.rejects(queued.ready(), otherQueueDriver);
  await assert.rejects(queued.readAndQueue(media, ['thumb']), {
    code: 'RESIZE_CONFIG_INVALID',
  });
  const database = buildLazyResizer(
    { database: { driver: 'postgres' } } as never,
    { name: 'database', storage: memoryStorage().storage },
  );
  await assert.rejects(
    database.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_INVALID',
      `\`database\` in ${WHERE} needs driver 'mongo'`,
    ),
  );
});

test('with tasks in code, a `queues` entry of another driver is still RESIZE_CONFIG_INVALID', () => {
  assert.throws(
    () =>
      buildLazyResizer({ queues: { default: { driver: 'redis' } } } as never, {
        storage: memoryStorage().storage,
        media: fakeMedia(),
        tasks: new MemoryTaskQueue(),
        logger: silentLogger,
      }),
    fails(ResizeConfigError, 'RESIZE_CONFIG_INVALID', '`queues.default`'),
  );
});

test('a storage driver without fromConfig, and any other kind of driver, are RESIZE_DRIVER_INVALID at construction, and the name stays free', () => {
  const storageOnly =
    ' is not a driver kind — `drivers` holds storage drivers only; pass a queue of your own as `tasks`, a media store as `media`';
  for (const [drivers, named] of [
    [{ storage: { bad: {} } }, '`drivers.storage.bad` needs a fromConfig'],
    [{ storage: { bad: { fromConfig: 1 } } }, '`drivers.storage.bad`'],
    [{ storage: { bad: null } }, '`drivers.storage.bad`'],
    [{ storage: 'x' }, '`drivers.storage` must be an object'],
    ['x', '`drivers` must be an object'],
    [{ database: { mongo: {} } }, `\`drivers.database\`${storageOnly}`],
    [{ queue: { redis: {} } }, `\`drivers.queue\`${storageOnly}`],
    [{ decoders: {} }, `\`drivers.decoders\`${storageOnly}`],
  ] as const) {
    assert.throws(
      () =>
        buildLazyResizer(
          {},
          {
            drivers: drivers as never,
            storage: memoryStorage().storage,
            media: fakeMedia(),
          },
        ),
      (err: unknown) => {
        fails(ResizeSetupError, 'RESIZE_DRIVER_INVALID', named)(err);
        assert.equal((err as ResizeError).retryable, false);
        return true;
      },
      named,
    );
  }
  // The name was never registered.
  buildLazyResizer(
    {},
    { storage: memoryStorage().storage, media: fakeMedia() },
  );
});

test('a storage driver that builds something that is not a storage is RESIZE_DRIVER_INVALID at first use', async () => {
  const noPublicUrl = buildLazyResizer(
    { storage: { driver: 'odd' } },
    {
      drivers: {
        storage: {
          odd: {
            fromConfig: () =>
              ({
                upload: async () => ({}),
                download: async () => Buffer.alloc(0),
              }) as never,
          },
        },
      },
      media: fakeMedia(),
    },
  );
  await assert.rejects(
    noPublicUrl.ready(),
    fails(ResizeSetupError, 'RESIZE_DRIVER_INVALID', '`drivers.storage.odd`'),
  );
});

test('a host driver under a built-in name wins', async () => {
  const memory = memoryStorageDriver();
  const resizer = buildLazyResizer(
    {
      storage: { driver: 'local', rootDir: './never', publicBaseUrl: '/m' },
    },
    { drivers: { storage: { local: memory } }, media: fakeMedia() },
  );
  assert.strictEqual(resizer.storage, memory.built[0]);
});

test('a storage driver whose fromConfig returns a promise is RESIZE_DRIVER_INVALID, and says so', async () => {
  const resizer = buildLazyResizer(
    { storage: { driver: 'slow' } },
    {
      drivers: {
        storage: {
          slow: { fromConfig: (async () => memoryStorage().storage) as never },
        },
      },
      media: fakeMedia(),
    },
  );
  const promised = fails(
    ResizeSetupError,
    'RESIZE_DRIVER_INVALID',
    `\`drivers.storage.slow\` (\`storage\` in ${WHERE}): fromConfig returned a promise — it must return the storage itself`,
  );
  assert.throws(() => resizer.storage, promised);
  await assert.rejects(resizer.ready(), promised);
});

test('`storage` given as a function is called once, on first use', async () => {
  const { storage } = memoryStorage();
  let calls = 0;
  const build = () => {
    calls += 1;
    return storage;
  };
  const lazy = buildLazyResizer(
    {},
    { storage: build, media: fakeMedia(), profiles, logger: silentLogger },
  );
  assert.equal(calls, 0);
  assert.equal(lazy.read({ id: 'm1' }, ['thumb'])[0].status, 'unavailable');
  assert.strictEqual(lazy.storage, storage);
  assert.equal(calls, 1);
  resetResizerForTests();
  const verified = await createResizer(
    {},
    { storage: build, media: fakeMedia(), logger: silentLogger },
  );
  assert.strictEqual(verified.storage, storage);
  assert.equal(calls, 2);
});

test('without a database section or media, first use is RESIZE_MEDIA_REQUIRED naming the config', async () => {
  const resizer = buildLazyResizer(
    {},
    { storage: memoryStorage().storage, logger: silentLogger },
  );
  await assert.rejects(
    resizer.ready(),
    fails(ResizeSetupError, 'RESIZE_MEDIA_REQUIRED', WHERE),
  );
});

test('without a storage section or option, first use is RESIZE_CONFIG_STORAGE_MISSING', async () => {
  const resizer = buildLazyResizer(
    {},
    { media: fakeMedia(), logger: silentLogger },
  );
  await assert.rejects(
    resizer.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_STORAGE_MISSING',
      `resize config: \`storage\` is missing — set storage: { driver: 'local', rootDir, publicBaseUrl } (or driver 's3') in ${WHERE}, or pass \`storage\` to createResizer()`,
    ),
  );
});

test('a database queue without a database section is RESIZE_CONFIG_INVALID', async () => {
  const resizer = buildLazyResizer(
    { queues: { default: { driver: 'database' } } },
    {
      storage: memoryStorage().storage,
      media: fakeMedia(),
      logger: silentLogger,
    },
  );
  await assert.rejects(
    resizer.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_INVALID',
      `\`queues.default\` in ${WHERE} uses driver 'database', which needs a \`database\` section`,
    ),
  );
});

test('options win over the config: storage, media, tasks: false, queueName', async (t) => {
  const fake = fakeDatabase(t);
  const memory = memoryStorageDriver();
  const { storage } = memoryStorage();
  const media = fakeMedia();
  const resizer = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: DATABASE,
      queues: { default: { driver: 'database' } },
    },
    {
      drivers: { storage: { memory } },
      storage,
      media,
      tasks: false,
      logger: silentLogger,
    },
  );
  // Given in code, readable at once.
  assert.strictEqual(resizer.storage, storage);
  assert.strictEqual(resizer.media, media);
  await resizer.ready();
  assert.equal(resizer.tasks, undefined);
  assert.equal(resizer.locks, undefined);
  assert.equal(memory.built.length, 0);
  assert.equal(fake.built.length, 0);

  const named = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: DATABASE,
      queue: 'default',
      queues: {
        default: { driver: 'database' },
        bulk: { driver: 'database' },
      },
    },
    {
      name: 'named',
      drivers: { storage: { memory } },
      queueName: 'bulk',
      logger: silentLogger,
    },
  );
  assert.equal(named.queueName, 'bulk');
  await named.verify();
  // Tasks given in code: the task queue of `queues` is never built.
  const tasks = new MemoryTaskQueue();
  const given = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: DATABASE,
      queues: { default: { driver: 'database' } },
    },
    {
      name: 'given',
      drivers: { storage: { memory } },
      tasks,
      logger: silentLogger,
    },
  );
  await given.ready();
  assert.strictEqual(given.tasks, tasks);
  assert.equal(fake.built.at(-1)?.taskQueueCalls.length, 0);
});

test('a metrics option reaches the Resizer; without one it is a LogMetrics on its logger', () => {
  const memory = memoryStorageDriver();
  const config = { storage: { driver: 'memory' } } as const;
  const sink = recordingMetrics();
  const metered = buildLazyResizer(config, {
    name: 'metered',
    drivers: { storage: { memory } },
    media: fakeMedia(),
    metrics: sink,
    logger: silentLogger,
  });
  assert.strictEqual(metered.metrics, sink);
  metricsOf(metered).count('resize.read', 1);
  assert.deepEqual(sink.calls[0].labels, { resizer: 'metered' });

  const plain = buildLazyResizer(config, {
    drivers: { storage: { memory } },
    media: fakeMedia(),
    logger: silentLogger,
  });
  assert.ok(plain.metrics instanceof LogMetrics);
});

test('configuredOptions: media (and locks beside a task queue in code) are readable at once; shareQueues keeps the task queue in the registry', async () => {
  const parts = fakeDatabaseParts();
  const drivers = { storage: { memory: memoryStorageDriver() } };
  const process: ProcessSections = {
    queues: resolveQueueEntries(
      { default: { driver: 'database' }, bulk: { driver: 'database' } },
      'the shared file',
    ),
    coordination: undefined,
  };
  const source = (): ConfigSource => ({
    own: () => ({ image: {}, storage: { driver: 'memory' } }),
    process: () => process,
    database: () => parts,
    where: { own: 'the own file', process: 'the shared file' },
    storageAdvice: 'or pass `storage` to the test',
  });
  const a = new Resizer(
    configuredOptions(source(), {
      drivers,
      shareQueues: 'test',
      logger: silentLogger,
    }),
  );
  assert.strictEqual(a.media, parts.media);
  const b = new Resizer(
    configuredOptions(source(), {
      name: 'b',
      drivers,
      tasks: new PlainTaskQueue(),
      shareQueues: 'test',
      logger: silentLogger,
    }),
  );
  assert.strictEqual(b.locks, parts.locks);
  const c = new Resizer(
    configuredOptions(source(), {
      name: 'c',
      drivers,
      shareQueues: 'test',
      logger: silentLogger,
    }),
  );
  await a.ready();
  await c.ready();
  assert.strictEqual(a.tasks, parts.built[0]);
  assert.strictEqual(a.tasks, c.tasks);
  assert.equal(parts.built.length, 1);
  assert.deepEqual(parts.taskQueueCalls[0].queues, ['default', 'bulk']);
  const notShared = (): never => {
    throw new Error('not shared');
  };
  assert.strictEqual(sharedPart('test', notShared), a.tasks);
  // Without shareQueues, each Resizer keeps its own task queue.
  const d = new Resizer(
    configuredOptions(source(), { name: 'd', drivers, logger: silentLogger }),
  );
  await d.ready();
  assert.notStrictEqual(d.tasks, a.tasks);
  assert.equal(parts.built.length, 2);
});
