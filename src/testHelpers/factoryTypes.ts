// Compiled by `npm run types:check:src` (`tsconfig.type-pins.json`, which the minimum-peers CI
// job runs) and by `npm run types:check` (`tsconfig.tests.json`), never run. It pins the config
// types: the core section types, the section a registered storage driver adds, the two kinds of
// `queues` entries, the nested partial a file that overrides part of a config writes, the shipped
// storage drivers as drivers of their own sections, and FrameworkResizer's `drivers` and `config`
// options.
import type {
  DriverContext,
  DriverRegistry,
  StorageDriver,
} from '../contracts/drivers.ts';
import type { ResizeStorage } from '../contracts/storage.ts';
import { LocalFsStorage } from '../drivers/fs.ts';
import { S3Storage } from '../drivers/s3.ts';
import { buildLazyResizer } from '../factory/createResizer.ts';
import type { ResizerConfig } from '../factory/types.ts';
import { FrameworkResizer } from '../framework/resizer.ts';
import { Resizer } from '../resizer.ts';
import type {
  FrameworkResizeConfig,
  LocalStorageConfig,
  PartialFrameworkResizeConfig,
  ProfileGeometry,
  S3StorageConfig,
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
  worker: { sharpConcurrency: 2 },
  coordination: { cooldownMs: 1000 },
} satisfies FrameworkResizeConfig;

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

// `queues` holds database and SQS entries, each with its own timing keys.
export const bothKinds = {
  queues: {
    default: { driver: 'database', maxAttempts: 3 },
    bulk: {
      driver: 'sqs',
      queueUrl: 'https://sqs.example/bulk',
      leaseMs: 60_000,
    },
  },
} satisfies ResizerConfig;
export const otherQueueDriver: ResizerConfig = {
  // @ts-expect-error an entry of `queues` has driver 'database' or 'sqs'
  queues: { bulk: { driver: 'redis', url: 'redis://r' } },
};
export const timingWrongType: ResizerConfig = {
  // @ts-expect-error a timing key keeps its type
  queues: { bulk: { driver: 'database', maxAttempts: '3' } },
};
export const sqsWithoutUrl: ResizerConfig = {
  // @ts-expect-error an SQS entry needs its queueUrl
  queues: { bulk: { driver: 'sqs' } },
};

// Every storage driver fits the registry, as a class with a static fromConfig or as an object.
export const memoryStorage: StorageDriver<{ driver: 'memory' }> = {
  fromConfig: () => storage,
};
export const allDrivers: DriverRegistry = {
  storage: { memory: memoryStorage, memoryClass: MemoryStorageDriver },
};
export const asyncStorage: StorageDriver<{ driver: 'memory' }> = {
  // @ts-expect-error fromConfig returns the storage itself, never a promise
  fromConfig: async () => storage,
};
export const queueDrivers: DriverRegistry = {
  // @ts-expect-error `drivers` holds storage drivers only
  queue: { redis: memoryStorage },
};

// The shipped storage drivers are drivers of their own sections.
export const shippedDrivers: {
  local: StorageDriver<LocalStorageConfig>;
  s3: StorageDriver<S3StorageConfig>;
} = { local: LocalFsStorage, s3: S3Storage };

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
      // @ts-expect-error `drivers` holds storage drivers only
      drivers: { database: { mongo: memoryStorage } },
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
    new FrameworkResizer({ config: { ...ownFile, queue: 'bulk' } }),
    // A storage built in code is an object or a synchronous function, called on first use.
    new FrameworkResizer({
      storage: () => new S3Storage({ bucketPublic: 'cdn' }),
    }),
    buildLazyResizer(
      {},
      { storage: () => new S3Storage({ bucketPublic: 'b' }) },
    ),
    new Resizer({ storage: () => storage, media: () => media }),
    new FrameworkResizer({
      // @ts-expect-error a part is built synchronously: no promise
      storage: async () => new S3Storage({ bucketPublic: 'cdn' }),
    }),
    new Resizer({
      storage,
      // @ts-expect-error a part is built synchronously: no promise
      media: async () => media,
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
