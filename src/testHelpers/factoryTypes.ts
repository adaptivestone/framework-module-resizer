// Compiled by `npm run types:check:src` (`tsconfig.type-pins.json`, which the minimum-peers CI
// job runs) and by `npm run types:check` (`tsconfig.tests.json`), never run. It pins the config
// types: the core section types, the sections a registered custom driver adds, custom queue entries
// with and without timing keys, the nested partial a file that overrides part of a config writes,
// the shipped drivers as drivers of their own sections, and FrameworkResizer's `drivers` and
// `config` options.
import type {
  DatabaseDriver,
  DriverContext,
  DriverRegistry,
  QueueDriver,
  StorageDriver,
} from '../contracts/drivers.ts';
import type { ResizeStorage } from '../contracts/storage.ts';
import { LocalFsStorage } from '../drivers/fs.ts';
import { MongoDatabase } from '../drivers/mongo/index.ts';
import { S3Storage } from '../drivers/s3.ts';
import { SqsTaskQueue } from '../drivers/sqs.ts';
import { databaseQueueDriver } from '../factory/databaseQueue.ts';
import type { ResizerConfig } from '../factory/types.ts';
import { FrameworkResizer } from '../framework/resizer.ts';
import { sqsBackendKey, validateSqsEntries } from '../helpers/queueSections.ts';
import { Resizer } from '../resizer.ts';
import type {
  DatabaseQueueConfig,
  FrameworkResizeConfig,
  LocalStorageConfig,
  MongoDatabaseConfig,
  PartialFrameworkResizeConfig,
  PictureUrls,
  ProfileGeometry,
  S3StorageConfig,
  SqsQueueConfig,
} from '../types.d.ts';
import { media, storage } from './contractShapes.ts';

export const local: LocalStorageConfig = {
  driver: 'local',
  rootDir: 'r',
  publicBaseUrl: '/m',
};

export const file = {
  mediaModelName: 'File',
  storage: local,
  queue: 'default',
  queues: { default: { driver: 'database' } },
} satisfies FrameworkResizeConfig;

// The explicit constructor config holds only this Resizer's sections.
const { queues: _queues, ...ownFile } = file;

export const processFile = {
  ...file,
  worker: { enabled: true },
  coordination: { cooldownMs: 1000 },
} satisfies FrameworkResizeConfig;

// Both levels of the URL map can be absent under strictNullChecks.
type Assert<T extends true> = T;
export type PictureUrlLookupPins = [
  Assert<undefined extends PictureUrls['sizes'][string] ? true : false>,
  Assert<
    undefined extends NonNullable<PictureUrls['sizes'][string]>[string]
      ? true
      : false
  >,
];

// biome-ignore lint/complexity/noStaticOnlyClass: pins that a class with a static fromConfig is a driver, as LocalFsStorage is
export class MemoryStorageDriver {
  static fromConfig(
    _section: { driver: 'memory'; bucket: string },
    _ctx: DriverContext,
  ): ResizeStorage {
    return storage;
  }
}

// A registry value is a class with a static fromConfig, or a plain object.
export const registry: DriverRegistry = {
  storage: { memory: MemoryStorageDriver },
};

export const custom: ResizerConfig<{
  storage: { memory: typeof MemoryStorageDriver };
}> = { storage: { driver: 'memory', bucket: 'b' } };

// Each directive sits on the line TypeScript reports the error on.
export const unregistered: ResizerConfig = {
  // @ts-expect-error a custom section without its driver registered
  storage: { driver: 'memory', bucket: 'b' },
};

export const wrong: ResizerConfig = {
  // @ts-expect-error rootDir must be a string
  storage: { driver: 'local', rootDir: 1, publicBaseUrl: '/m' },
};

export const partial: ResizerConfig = {
  limits: { sourcePixels: 1 },
};

export const withCustom = {
  ...file,
  storage: { driver: 'memory', bucket: 'b' },
} satisfies FrameworkResizeConfig<{
  storage: { memory: typeof MemoryStorageDriver };
}>;

// A nested partial: a file that overrides part of a config.
export const override = {
  limits: { sourcePixels: 1 },
  encode: { sharpen: false },
  upload: { maxBytes: 10 },
} satisfies PartialFrameworkResizeConfig;

// The rc.2 form of an environment file still compiles.
export const envFile = {
  storage: { driver: 's3', bucketPublic: 'b' },
} satisfies Partial<FrameworkResizeConfig>;

export const shallow = {
  limits: { sourcePixels: 1 },
} satisfies Partial<FrameworkResizeConfig>;

// Every entry point accepts the same nested image overrides, with no defaults spread.
export const partialImage = new Resizer({
  storage,
  media,
  config: { upload: { maxBytes: 1000 }, encode: { sharpen: { cover: false } } },
});

export const wrongNested = {
  // @ts-expect-error a nested key still has its type
  limits: { sourcePixels: 'x' },
} satisfies PartialFrameworkResizeConfig;

// A custom queue driver adds its section to `queues`; the built-in kinds stay.
export const redisQueue: QueueDriver<{ driver: 'redis'; url: string }> = {
  validate: (entries, ctx) => {
    for (const entry of entries) {
      entry.section.url.startsWith(ctx.where);
    }
  },
  fromConfig: () => {
    throw new Error('never run');
  },
};
export const withRedis = {
  queues: {
    default: { driver: 'database' },
    bulk: { driver: 'redis', url: 'redis://r' },
  },
} satisfies ResizerConfig<{ queue: { redis: typeof redisQueue } }>;
// A custom queue entry may carry the timing keys the core reads from every entry.
export const withRedisTiming = {
  queues: {
    bulk: {
      driver: 'redis',
      url: 'redis://r',
      maxAttempts: 3,
      leaseMs: 60_000,
    },
  },
} satisfies ResizerConfig<{ queue: { redis: typeof redisQueue } }>;
export const redisTimingWrongType: ResizerConfig<{
  queue: { redis: typeof redisQueue };
}> = {
  // @ts-expect-error a timing key keeps its type
  queues: { bulk: { driver: 'redis', url: 'redis://r', maxAttempts: '3' } },
};
export const redisWithoutUrl: ResizerConfig<{
  queue: { redis: typeof redisQueue };
}> = {
  // @ts-expect-error a custom queue section keeps its own required keys
  queues: { bulk: { driver: 'redis' } },
};

// Every concrete driver fits the registry, and one validator signature serves them all.
export const sqsQueue: QueueDriver<SqsQueueConfig> = {
  backendOf: (section) => section.queueUrl,
  validate: validateSqsEntries,
  fromConfig: () => {
    throw new Error('never run');
  },
};
export const memoryStorage: StorageDriver<{ driver: 'memory' }> = {
  fromConfig: () => storage,
};
export const allDrivers: DriverRegistry = {
  storage: { memory: memoryStorage, memoryClass: MemoryStorageDriver },
  queue: { redis: redisQueue, sqs: sqsQueue },
};

// The shipped drivers are drivers of their own sections, so the built-in table can hold them.
export const shippedDrivers: {
  local: StorageDriver<LocalStorageConfig>;
  s3: StorageDriver<S3StorageConfig>;
  mongo: DatabaseDriver<MongoDatabaseConfig>;
  database: QueueDriver<DatabaseQueueConfig>;
  sqs: QueueDriver<SqsQueueConfig>;
} = {
  local: LocalFsStorage,
  s3: S3Storage,
  mongo: MongoDatabase,
  database: databaseQueueDriver,
  sqs: {
    backendOf: sqsBackendKey,
    validate: validateSqsEntries,
    fromConfig: SqsTaskQueue.fromConfig,
  },
};
export const shippedRegistry: DriverRegistry = {
  storage: { local: LocalFsStorage, s3: S3Storage },
  database: { mongo: MongoDatabase },
  queue: { database: databaseQueueDriver, sqs: SqsTaskQueue },
};

// A queue driver of its own section.
export const plainQueue: QueueDriver<{ driver: 'plain' }> = {
  fromConfig: () => {
    throw new Error('never run');
  },
};

// The registry reaches FrameworkResizer: its `config` option takes the sections of its `drivers`.
// Never called: constructing would register a Resizer.
export function frameworkResizers(): Resizer[] {
  const plainResizer: Resizer = new FrameworkResizer(); // no drivers; still a Resizer
  const withQueues = { ...ownFile, queues: file.queues };
  const withWorker = { ...ownFile, worker: processFile.worker };
  const withCoordination = {
    ...ownFile,
    coordination: processFile.coordination,
  };
  return [
    plainResizer,
    new FrameworkResizer({
      // @ts-expect-error process-wide queues belong in src/config/resize.ts
      config: withQueues,
    }),
    new FrameworkResizer({
      // @ts-expect-error process-wide worker settings belong in src/config/resize.ts
      config: withWorker,
    }),
    new FrameworkResizer({
      // @ts-expect-error process-wide coordination belongs in src/config/resize.ts
      config: withCoordination,
    }),
    new FrameworkResizer({
      // @ts-expect-error the framework owns its database driver
      drivers: { database: { mongo: MongoDatabase } },
    }),
    new FrameworkResizer({
      drivers: { storage: { memory: MemoryStorageDriver } },
      config: { ...ownFile, storage: { driver: 'memory', bucket: 'b' } },
    }),
    new FrameworkResizer({
      config: {
        ...ownFile,
        // @ts-expect-error a custom storage section in the config option without its driver
        storage: { driver: 'memory', bucket: 'b' },
      },
    }),
    new FrameworkResizer({
      drivers: { queue: { plain: plainQueue } },
      config: { ...ownFile, queue: 'bulk' },
    }),
    new FrameworkResizer({
      drivers: { storage: { memory: MemoryStorageDriver } },
      config: {
        ...ownFile,
        // @ts-expect-error a registered driver's section keeps its field types
        storage: { driver: 'memory', bucket: 1 },
      },
    }),
  ];
}

export const geometryPins: ProfileGeometry[] = [
  { mode: 'inside', width: 10 },
  { mode: 'inside', height: 10 },
  { mode: 'cover', width: 10, height: 10 },
  // @ts-expect-error inside requires at least one bound
  { mode: 'inside' },
  // @ts-expect-error a crop requires the aspect ratio
  { mode: 'cover', width: 10 },
  // @ts-expect-error width is a dimension, not a mode
  { mode: 'width', width: 10 },
  // @ts-expect-error height is a dimension, not a mode
  { mode: 'height', height: 10 },
];
