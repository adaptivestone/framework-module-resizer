// mongoParts(): the Resizer's MongoDB parts on one connection — the host's media, and locks and the
// task queue on the package's ResizeLock and ResizeTask models.
import type { QueueTimingOptions, ResizeLogger } from '../../types.d.ts';
import { MongoLockStore } from './locks.ts';
import { type MongoMediaModel, MongoMediaStore } from './media.ts';
import { createResizeModels } from './models.ts';
import { MongoTaskQueue, type MongoTaskQueueOptions } from './taskQueue.ts';

export interface MongoPartsOptions {
  mediaModel: MongoMediaModel; // the host media model (its schema spreads resizeMediaSchemaFragment)
  timing?: Partial<QueueTimingOptions>; // queue timing; missing values use the defaults
  logger?: ResizeLogger;
}

export interface MongoParts {
  media: MongoMediaStore;
  locks: MongoLockStore;
  tasks: MongoTaskQueue;
}

/**
 * The `media`, `locks` and `tasks` options of a Resizer on `connection`. The package's ResizeTask
 * and ResizeLock models are registered with autoIndex off: create their indexes through your
 * migration process. Call it once per process and spread the same parts into every Resizer (each
 * call makes its own task queue).
 */
export function mongoParts(
  // biome-ignore lint/suspicious/noExplicitAny: a Mongoose connection (types only, no import)
  connection: any,
  opts: MongoPartsOptions,
): MongoParts {
  const { media, locks, taskQueue } = mongoStores(connection, opts.mediaModel);
  return {
    media,
    locks,
    tasks: taskQueue({ timing: opts.timing, logger: opts.logger }),
  };
}

// Both constructors use the same registered models. The factory builds the queue later, with the
// names and timing of `queues`, while mongoParts returns a queue at once.
export function mongoStores(
  connection: Parameters<typeof createResizeModels>[0],
  mediaModel: MongoMediaModel,
) {
  const { ResizeTask, ResizeLock } = createResizeModels(
    connection,
    mediaModel.modelName ? { mediaModelName: mediaModel.modelName } : {},
  );
  return {
    media: new MongoMediaStore({ model: mediaModel }),
    locks: new MongoLockStore({ model: ResizeLock }),
    taskQueue: (options: Omit<MongoTaskQueueOptions, 'model'>) =>
      new MongoTaskQueue({ ...options, model: ResizeTask }),
  };
}
