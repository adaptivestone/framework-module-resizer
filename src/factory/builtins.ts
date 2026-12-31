// What a config can name: the storage drivers 'local' and 's3', the database driver 'mongo' and
// the queue drivers 'database' and 'sqs'. The AWS drivers import their SDK on first use, so
// nothing here loads an optional package.
import type {
  DatabaseParts,
  QueueEntry,
  StorageDriver,
} from '../contracts/drivers.ts';
import type { TaskQueue } from '../contracts/taskQueue.ts';
import { LocalFsStorage } from '../drivers/fs.ts';
import { MongoDatabase } from '../drivers/mongo/database.ts';
import { S3Storage } from '../drivers/s3.ts';
import { SqsTaskQueue } from '../drivers/sqs.ts';
import { invalidConfig, isRecord } from '../helpers/checks.ts';
import type {
  MongoDatabaseConfig,
  ResizeLogger,
  SqsQueueConfig,
} from '../types.d.ts';

/** The built-in storage drivers by name; a host's driver of the same name wins over one. */
export const builtinStorage: Record<string, StorageDriver> = {
  local: LocalFsStorage,
  s3: S3Storage,
};

/** The parts of createResizer's `database` section in `where` (undefined without one). */
export function mongoPartsOf(
  section: unknown,
  where: string,
): DatabaseParts | undefined {
  if (section === undefined) {
    return undefined;
  }
  if (!isRecord(section) || section.driver !== 'mongo') {
    throw invalidConfig(`\`database\` in ${where} needs driver 'mongo'`);
  }
  return MongoDatabase.fromConfig(
    section as unknown as MongoDatabaseConfig,
    where,
  );
}

/**
 * The one task queue of `entries` (not empty, all on one driver): SqsTaskQueue, or the task queue
 * of the config's database, serving every name with its own timing.
 */
export function taskQueueOf(
  entries: readonly QueueEntry[],
  ctx: {
    where: string; // the config that defines `queues`, as messages name it
    logger: ResizeLogger;
    database: () => DatabaseParts | undefined; // the config's database parts, if any
  },
): TaskQueue {
  const [first] = entries;
  if (first.section.driver === 'sqs') {
    return SqsTaskQueue.fromConfig(
      entries as readonly QueueEntry<SqsQueueConfig>[],
      ctx,
    );
  }
  const database = ctx.database();
  if (!database) {
    throw invalidConfig(
      `\`queues.${first.name}\` in ${ctx.where} uses driver 'database', which needs a \`database\` section`,
    );
  }
  const timing = new Map(entries.map((entry) => [entry.name, entry.timing]));
  return database.taskQueue({
    queues: entries.map((entry) => entry.name),
    getTiming: (queue) => timing.get(queue),
    logger: ctx.logger,
  });
}
