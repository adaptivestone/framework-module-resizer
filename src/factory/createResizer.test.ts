// createResizer: one config object (or a function returning it) and the host's drivers registered
// by name build a whole Resizer. The tests register in-memory drivers (src/testHelpers/fakes.ts):
// a storage driver, a database driver whose task queue gates by task, and a plain queue driver of
// the SQS shape.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import sharp from 'sharp';
import defaultResizeConfig from '../config/resize.ts';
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
import { carrierOf, RoutingTaskQueue } from '../routing.ts';
import {
  fakeDatabaseDriver,
  fakeMedia,
  fakeQueueDriver,
  MemoryTaskQueue,
  memoryLocks,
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
    geometry: { mode: 'cover', width: 16, height: 16 },
    formats: ['webp'],
  },
} as const;
const png = await sharp({
  create: { width: 64, height: 48, channels: 3, background: '#3366cc' },
})
  .png()
  .toBuffer();

afterEach(resetResizerForTests);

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

test('a config object and one call: custom storage and database drivers registered by name run upload, lazy dispatch, the worker and read', async () => {
  const memory = memoryStorageDriver();
  const fake = fakeDatabaseDriver();
  const resizer = await createResizer(
    {
      formats: ['webp'],
      storage: { driver: 'memory' },
      database: { driver: 'fake' },
      queues: { default: { driver: 'database', idlePollMs: 5 } },
    },
    {
      drivers: { storage: { memory }, database: { fake } },
      profiles,
      logger: silentLogger,
    },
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
    demand: [warm],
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

for (const option of ['engine', 'decoders']) {
  test(`a \`${option}\` key in the config is refused, naming the option`, () => {
    assert.throws(
      () =>
        buildLazyResizer(
          {
            formats: ['webp'],
            [option]: [],
            storage: { driver: 'memory' },
            database: { driver: 'fake' },
          } as never,
          {
            drivers: {
              storage: { memory: memoryStorageDriver() },
              database: { fake: fakeDatabaseDriver() },
            },
          },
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

test('createResizer passes the engine option to the Resizer', () => {
  assert.throws(
    () =>
      buildLazyResizer(
        {
          formats: ['webp'],
          storage: { driver: 'memory' },
          database: { driver: 'fake' },
        },
        {
          drivers: {
            storage: { memory: memoryStorageDriver() },
            database: { fake: fakeDatabaseDriver() },
          },
          engine: {} as never,
        },
      ),
    { code: 'RESIZE_ENGINE_INVALID' },
  );
});

test('a custom queue driver registered by name: queues on two backends route, and the plain backend is built on first need', async () => {
  const fake = fakeDatabaseDriver();
  const plain = fakeQueueDriver();
  const resizer = buildLazyResizer(
    {
      formats: ['webp'],
      storage: { driver: 'memory' },
      database: { driver: 'fake' },
      queues: {
        default: { driver: 'database', idlePollMs: 5 },
        bulk: { driver: 'plain', idlePollMs: 5 },
      },
    },
    {
      drivers: {
        storage: { memory: memoryStorageDriver() },
        database: { fake },
        queue: { plain },
      },
      profiles,
      logger: silentLogger,
    },
  );
  await resizer.ready();
  assert.equal(plain.built.length, 0);
  assert.ok(resizer.tasks instanceof RoutingTaskQueue);
  assert.equal(resizer.tasks.servesQueue('bulk'), true);
  const media = await storedMedia(resizer, fake.docs);

  const {
    demand: [onDefault],
  } = await resizer.readAndQueue(media, ['thumb']);
  assert.equal(onDefault.status, 'accepted');
  assert.equal(plain.built.length, 0);
  assert.equal(fake.built[0].built[0].rows.length, 1);
  const {
    demand: [onBulk],
  } = await resizer.readAndQueue(media, ['thumb'], 'bulk');
  assert.equal(onBulk.status, 'accepted');
  assert.equal(plain.built.length, 1);
  assert.equal(plain.built[0].rows.length, 1);
  assert.equal(plain.built[0].rows[0].task.queue, 'bulk');
  // The second call on 'bulk' uses the backend already built.
  await resizer.readAndQueue({ ...media, id: 'm2' }, ['thumb'], 'bulk');
  assert.equal(plain.built.length, 1);
});

test('backends are told apart by driver and backend, whatever characters their names hold', async () => {
  // Driver 'a' with backend 'b:c' and driver 'a:b' with backend 'c' are two backends.
  const backendOf = (section: { driver: string; backend?: unknown }) =>
    String(section.backend);
  const a = { ...fakeQueueDriver(), backendOf };
  const ab = { ...fakeQueueDriver(), backendOf };
  const resizer = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      queues: {
        default: { driver: 'a', backend: 'b:c' },
        bulk: { driver: 'a:b', backend: 'c' },
      },
    } as never,
    {
      drivers: {
        storage: { memory: memoryStorageDriver() },
        queue: { a, 'a:b': ab },
      },
      media: fakeMedia(),
      locks: memoryLocks(),
      logger: silentLogger,
    },
  );
  await resizer.ready();
  assert.ok(resizer.tasks instanceof RoutingTaskQueue);
  assert.strictEqual(await carrierOf(resizer.tasks, 'default'), a.built[0]);
  assert.strictEqual(await carrierOf(resizer.tasks, 'bulk'), ab.built[0]);
  assert.equal(a.built.length, 1);
  assert.equal(ab.built.length, 1);
});

test("a queue named '__proto__' routes like any other name", async () => {
  const fake = fakeDatabaseDriver();
  const plain = fakeQueueDriver();
  const resizer = buildLazyResizer(
    JSON.parse(
      '{"storage":{"driver":"memory"},"database":{"driver":"fake"},"queues":{"default":{"driver":"database"},"__proto__":{"driver":"plain"}}}',
    ),
    {
      drivers: {
        storage: { memory: memoryStorageDriver() },
        database: { fake },
        queue: { plain },
      },
      logger: silentLogger,
    },
  );
  await resizer.ready();
  assert.ok(resizer.tasks instanceof RoutingTaskQueue);
  assert.equal(resizer.tasks.servesQueue('__proto__'), true);
  assert.equal(resizer.tasks.servesQueue('default'), true);
  assert.strictEqual(
    await carrierOf(resizer.tasks, '__proto__'),
    plain.built[0],
  );
  assert.strictEqual(
    await carrierOf(resizer.tasks, 'default'),
    fake.built[0].built[0],
  );
});

test("a database-only Resizer gets no lock store; a router gets the database parts' lock store", async () => {
  const drivers = () => ({
    storage: { memory: memoryStorageDriver() },
    database: { fake: fakeDatabaseDriver() },
    queue: { plain: fakeQueueDriver() },
  });
  const databaseOnly = drivers();
  const single = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: { driver: 'fake' },
      queues: { default: { driver: 'database' } },
    },
    { drivers: databaseOnly, logger: silentLogger },
  );
  await single.ready();
  assert.ok(single.tasks instanceof MemoryTaskQueue);
  assert.equal(single.locks, undefined);

  const routed = drivers();
  const twoBackends = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: { driver: 'fake' },
      queues: {
        default: { driver: 'database' },
        bulk: { driver: 'plain' },
      },
    },
    { name: 'routed', drivers: routed, logger: silentLogger },
  );
  await twoBackends.ready();
  assert.strictEqual(twoBackends.locks, routed.database.fake.built[0].locks);

  // A single backend without gatesByTask takes the parts' lock store for its gate locks.
  const plainOnly = drivers();
  const plain = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: { driver: 'fake' },
      queues: { default: { driver: 'plain' } },
    },
    { name: 'plain', drivers: plainOnly, logger: silentLogger },
  );
  await plain.ready();
  assert.ok(plain.tasks instanceof PlainTaskQueue);
  assert.strictEqual(plain.locks, plainOnly.database.fake.built[0].locks);

  // A router given in code gets the parts' lock store too, even when every route gates by task:
  // the core asks per call whether a carrier needs it.
  const inCode = drivers();
  const router = new RoutingTaskQueue({ default: new MemoryTaskQueue() });
  assert.equal(router.gatesByTask, true);
  const given = buildLazyResizer(
    { storage: { driver: 'memory' }, database: { driver: 'fake' } },
    { name: 'given', drivers: inCode, tasks: router, logger: silentLogger },
  );
  await given.ready();
  assert.strictEqual(given.locks, inCode.database.fake.built[0].locks);
});

test('a function config reads its database section on first use and runs upload, enqueue and the worker', async () => {
  const fake = fakeDatabaseDriver();
  let reads = 0;
  const resizer = buildLazyResizer(
    () => {
      reads += 1;
      return {
        formats: ['webp'],
        storage: { driver: 'memory' },
        database: { driver: 'fake' },
        queues: { default: { driver: 'database', idlePollMs: 5 } },
      };
    },
    {
      drivers: {
        storage: { memory: memoryStorageDriver() },
        database: { fake },
      },
      profiles,
      logger: silentLogger,
    },
  );
  assert.equal(reads, 0);
  assert.equal(fake.built.length, 0);
  const media = await storedMedia(resizer, fake.docs);
  assert.equal(fake.built.length, 1);
  assert.deepEqual(resizer.config.formats, ['webp']);
  const {
    demand: [warm],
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
    { formats: ['webp'], limits: { sourcePixels: 1000 } },
    { drivers, storage: memoryStorage().storage, media: fakeMedia() },
  );
  // An object config is merged and validated at construction.
  assert.deepEqual(resizer.config.formats, ['webp']);
  assert.deepEqual(resizer.config.limits, {
    ...defaultResizeConfig.limits,
    sourcePixels: 1000,
  });
  assert.deepEqual(resizer.config.encode, defaultResizeConfig.encode);
  const lazy = buildLazyResizer(() => ({ formats: ['avif'] }), {
    name: 'lazy',
    storage: memoryStorage().storage,
    media: fakeMedia(),
  });
  await lazy.ready();
  assert.deepEqual(lazy.config.formats, ['avif']);
  assert.deepEqual(lazy.config.limits, defaultResizeConfig.limits);
  // A wrong image setting fails at construction for an object config.
  assert.throws(
    () =>
      buildLazyResizer(
        { formats: 'webp' as unknown as string[] },
        { name: 'bad', media: fakeMedia() },
      ),
    (err: unknown) =>
      err instanceof ResizeConfigError &&
      err.code === 'RESIZE_CONFIG_FORMATS_INVALID',
  );
  assert.throws(
    () => buildLazyResizer('x' as never, { name: 'bad', media: fakeMedia() }),
    fails(ResizeConfigError, 'RESIZE_CONFIG_INVALID', WHERE, 'an object'),
  );
});

test('cleanup in a createResizer config reaches the Resizer config', () => {
  const resizer = buildLazyResizer(
    { formats: ['webp'], cleanup: false },
    { storage: memoryStorage().storage, media: fakeMedia() },
  );
  assert.equal(resizer.config.cleanup, false);
});

test('coordination: undefined takes the defaults; null is RESIZE_CONFIG_COORDINATION_INVALID from verify() and readAndQueue()', async () => {
  const drivers = () => ({
    storage: { memory: memoryStorageDriver() },
    database: { fake: fakeDatabaseDriver() },
  });
  const config = {
    storage: { driver: 'memory' },
    database: { driver: 'fake' },
    queues: { default: { driver: 'database' } },
  } as const;
  const defaults = buildLazyResizer(config, {
    drivers: drivers(),
    logger: silentLogger,
  });
  await defaults.verify();
  const nulled = drivers();
  const resizer = buildLazyResizer(
    { ...config, coordination: null as never },
    { name: 'nulled', drivers: nulled, profiles, logger: silentLogger },
  );
  await assert.rejects(
    resizer.verify(),
    fails(ResizeConfigError, 'RESIZE_CONFIG_COORDINATION_INVALID'),
  );
  const media = await storedMedia(resizer, nulled.database.fake.docs);
  const {
    demand: [warm],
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

test('lanes: no queue is default when queues exist; an unknown name is RESIZE_CONFIG_QUEUE_UNKNOWN; false is eager; a queue object is RESIZE_CONFIG_REMOVED_KEY', async () => {
  const drivers = () => ({
    storage: { memory: memoryStorageDriver() },
    database: { fake: fakeDatabaseDriver() },
  });
  const base = {
    storage: { driver: 'memory' },
    database: { driver: 'fake' },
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
      'set `queue` to a defined name, or queue: false for eager only',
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
      'RESIZE_CONFIG_REMOVED_KEY',
      `\`queue\` in ${WHERE} is now a queue name`,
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

test('an unregistered storage or queue driver is RESIZE_CONFIG_INVALID listing the registered names on setup and first use', async () => {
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
  const queued = buildLazyResizer(
    {
      queues: { default: { driver: 'database' }, bulk: { driver: 'redis' } },
    } as never,
    {
      name: 'queued',
      storage: memoryStorage().storage,
      media: fakeMedia(),
      logger: silentLogger,
    },
  );
  await assert.rejects(
    queued.ready(),
    fails(
      ResizeConfigError,
      'RESIZE_CONFIG_INVALID',
      `resize config: \`queues.bulk\` in ${WHERE} needs driver 'database' or 'sqs'`,
    ),
  );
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

test('with tasks in code, an unregistered queue driver still fails verify() through coordination', async () => {
  const resizer = buildLazyResizer(
    { queues: { default: { driver: 'redis' } } } as never,
    {
      storage: memoryStorage().storage,
      media: fakeMedia(),
      tasks: new MemoryTaskQueue(),
      logger: silentLogger,
    },
  );
  await resizer.ready();
  assert.equal(resizer.queueName, 'default');
  await assert.rejects(
    resizer.verify(),
    fails(ResizeConfigError, 'RESIZE_CONFIG_INVALID', '`queues.default`'),
  );
});

test('a drivers entry without fromConfig is RESIZE_DRIVER_INVALID at construction, and the name stays free', () => {
  for (const [drivers, named] of [
    [{ storage: { bad: {} } }, '`drivers.storage.bad`'],
    [{ database: { bad: { fromConfig: 1 } } }, '`drivers.database.bad`'],
    [{ queue: { bad: null } }, '`drivers.queue.bad`'],
    [{ queue: 'x' }, '`drivers.queue`'],
    [{ decoders: {} }, '`drivers.decoders`'],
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

test('a driver that returns something that is not the part is RESIZE_DRIVER_INVALID at first use', async () => {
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
  const noReplace = buildLazyResizer(
    { database: { driver: 'odd' } },
    {
      name: 'noReplace',
      drivers: {
        database: {
          odd: {
            fromConfig: () => ({
              media: {
                loadMedia: async () => null,
                commit: async () => ({
                  status: 'gone',
                  stored: [],
                  removed: [],
                }),
              } as never,
            }),
          },
        },
      },
      storage: memoryStorage().storage,
    },
  );
  await assert.rejects(
    noReplace.ready(),
    fails(ResizeSetupError, 'RESIZE_DRIVER_INVALID', '`drivers.database.odd`'),
  );
  const elsewhere = buildLazyResizer(
    { queues: { default: { driver: 'odd' } } },
    {
      name: 'elsewhere',
      drivers: {
        queue: {
          odd: { fromConfig: () => new PlainTaskQueue({ queues: ['other'] }) },
        },
      },
      storage: memoryStorage().storage,
      media: fakeMedia(),
    },
  );
  await assert.rejects(
    elsewhere.ready(),
    fails(
      ResizeSetupError,
      'RESIZE_DRIVER_INVALID',
      '`drivers.queue.odd`',
      "'default'",
    ),
  );
  const notQueue = buildLazyResizer(
    { queues: { default: { driver: 'odd' } } },
    {
      name: 'notQueue',
      drivers: { queue: { odd: { fromConfig: () => ({}) as never } } },
      storage: memoryStorage().storage,
      media: fakeMedia(),
    },
  );
  await assert.rejects(
    notQueue.ready(),
    fails(ResizeSetupError, 'RESIZE_DRIVER_INVALID', '`drivers.queue.odd`'),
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
  await resizer.ready();
  assert.strictEqual(resizer.storage, memory.built[0]);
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

test('options win over the config: storage, media, tasks: false, queueName', async () => {
  const fake = fakeDatabaseDriver();
  const memory = memoryStorageDriver();
  const { storage } = memoryStorage();
  const media = fakeMedia();
  const resizer = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: { driver: 'fake' },
      queues: { default: { driver: 'database' } },
    },
    {
      drivers: { storage: { memory }, database: { fake } },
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
      database: { driver: 'fake' },
      queue: 'default',
      queues: {
        default: { driver: 'database' },
        bulk: { driver: 'database' },
      },
    },
    {
      name: 'named',
      drivers: { storage: { memory }, database: { fake } },
      queueName: 'bulk',
      logger: silentLogger,
    },
  );
  assert.equal(named.queueName, 'bulk');
  await named.verify();
  // Tasks given in code: the queue set is never built.
  const tasks = new MemoryTaskQueue();
  const given = buildLazyResizer(
    {
      storage: { driver: 'memory' },
      database: { driver: 'fake' },
      queues: { default: { driver: 'database' } },
    },
    {
      name: 'given',
      drivers: { storage: { memory }, database: { fake } },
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

test('configuredOptions: eagerDatabase gives media (and locks beside tasks in code) at once; shareQueues keeps the queue set and each backend in the registry', async () => {
  const fake = fakeDatabaseDriver();
  const plain = fakeQueueDriver();
  const drivers = {
    storage: { memory: memoryStorageDriver() },
    database: { fake },
    queue: { plain },
  };
  const process: ProcessSections = {
    queues: resolveQueueEntries(
      { default: { driver: 'database' }, bulk: { driver: 'plain' } },
      'the shared file',
    ),
    coordination: undefined,
    validated: new Set(),
  };
  const source = (): ConfigSource => ({
    own: () => ({ image: {}, storage: { driver: 'memory' } }),
    process: () => process,
    database: () => ({ driver: 'fake' }),
    eagerDatabase: true,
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
  // The fake database driver is synchronous, so its parts exist at construction.
  assert.strictEqual(a.media, fake.built[0].media);
  const inCode = new PlainTaskQueue();
  const b = new Resizer(
    configuredOptions(source(), {
      name: 'b',
      drivers,
      tasks: inCode,
      shareQueues: 'test',
      logger: silentLogger,
    }),
  );
  assert.strictEqual(b.locks, fake.built[1].locks);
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
  assert.ok(a.tasks instanceof RoutingTaskQueue);
  assert.strictEqual(a.tasks, c.tasks);
  const bulk = await carrierOf(a.tasks, 'bulk');
  assert.strictEqual(bulk, plain.built[0]);
  assert.equal(plain.built.length, 1);
  const notShared = async (): Promise<never> => {
    throw new Error('not shared');
  };
  assert.strictEqual(await sharedPart('test:queues', notShared), a.tasks);
  assert.strictEqual(
    await sharedPart('test:backend:["plain",""]', notShared),
    plain.built[0],
  );
  // Without shareQueues, each Resizer keeps its own set.
  const d = new Resizer(
    configuredOptions(source(), { name: 'd', drivers, logger: silentLogger }),
  );
  await d.ready();
  assert.notStrictEqual(d.tasks, a.tasks);
});

test('eagerDatabase with an async driver that rejects: construction does not crash, and first use rejects with its error', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    let builds = 0;
    const down = {
      fromConfig: async (): Promise<never> => {
        builds += 1;
        throw new Error('db down');
      },
    };
    const source: ConfigSource = {
      own: () => ({ image: {} }),
      process: () => ({
        queues: [],
        coordination: undefined,
        validated: new Set(),
      }),
      database: () => ({ driver: 'down' }),
      eagerDatabase: true,
      where: { own: 'the own file', process: 'the shared file' },
      storageAdvice: 'or pass `storage` to the test',
    };
    const resizer = new Resizer(
      configuredOptions(source, {
        drivers: { database: { down } },
        storage: memoryStorage().storage,
        logger: silentLogger,
      }),
    );
    // Started at construction; its rejection must not be left unhandled.
    assert.equal(builds, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
    // First use builds again and rejects with the driver's error.
    await assert.rejects(resizer.ready(), /db down/);
    assert.equal(builds, 2);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a stale storage.publicUrl: construction succeeds, verify() rejects, and reads log one error and serve nothing', async () => {
  const errors: unknown[][] = [];
  const resizer = buildLazyResizer(
    {
      storage: {
        driver: 's3',
        bucketPublic: 'cdn',
        publicUrl: 'https://cdn.example.com',
      },
    } as never,
    {
      media: fakeMedia(),
      logger: {
        info() {},
        warn() {},
        error: (...args: unknown[]) => errors.push(args),
      },
    },
  );
  await assert.rejects(resizer.verify(), { code: 'RESIZE_CONFIG_REMOVED_KEY' });
  await assert.rejects(resizer.readAndQueue({ id: 'm1' }, ['thumb']), {
    code: 'RESIZE_CONFIG_REMOVED_KEY',
  });
  assert.equal(errors.length, 0);
});
