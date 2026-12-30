// How a config section becomes a part. A storage driver is registered by name (`drivers.storage`)
// and is anything with a `fromConfig` function: a class with a static method (LocalFsStorage) or a
// plain object. A queue or a media store of the host's own is passed as `tasks` or `media`.
import type {
  QueueConfig,
  QueueTimingOptions,
  ResizeLogger,
} from '../types.d.ts';
import type { LockStore } from './locks.ts';
import type { MediaStore } from './media.ts';
import type { ResizeStorage } from './storage.ts';
import type { TaskQueue } from './taskQueue.ts';

/** What a driver's `fromConfig` is given beside its section. */
export interface DriverContext {
  logger: ResizeLogger;
  /** The config as messages name it, e.g. a config file, for the driver's own errors. */
  where: string;
}

/**
 * Builds the storage from the config's `storage` section, synchronously: it connects on first
 * use. `S` is its section type; the default holds every concrete driver.
 */
export interface StorageDriver<
  S extends { driver: string } = { driver: string },
> {
  fromConfig(section: S, ctx: DriverContext): ResizeStorage;
}

/** The parts on one database: the media store, and what shares its connection. */
export interface DatabaseParts {
  media: MediaStore;
  /** Used only beside a task queue without `gatesByTask`, for its gate locks. */
  locks: LockStore;
  /** A task queue on this database, serving exactly `queues`, each with its own timing. */
  taskQueue(opts: {
    queues: readonly string[];
    getTiming(queue: string): Partial<QueueTimingOptions> | undefined;
    logger: ResizeLogger;
  }): TaskQueue;
}

/** One `queues` entry, validated: its name, the section as the config holds it, its timing. */
export interface QueueEntry<S extends QueueConfig = QueueConfig> {
  name: string;
  section: S;
  /** Complete and validated: the entry's timing keys over the defaults. */
  timing: QueueTimingOptions;
}

/** The host's storage drivers by name; one wins over the built-in one of the same name. */
export interface DriverRegistry {
  storage?: Record<string, StorageDriver>;
}
