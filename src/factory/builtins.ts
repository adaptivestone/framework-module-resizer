// What a config can name: the storage drivers 'local' and 's3', the database driver 'mongo' and
// the queue drivers 'database' and 'sqs'. Each driver module is imported only when a config
// selects it, with a literal dynamic import, so the main entry reaches no driver and an optional
// SDK loads only with its driver.
import type {
  DatabaseParts,
  QueueEntry,
  StorageDriver,
} from '../contracts/drivers.ts';
import type { TaskQueue } from '../contracts/taskQueue.ts';
import { invalidConfig, isRecord } from '../helpers/checks.ts';
import { importDriver } from '../helpers/peers.ts';
import type {
  LocalStorageConfig,
  MongoDatabaseConfig,
  ResizeLogger,
  S3StorageConfig,
  SqsQueueConfig,
} from '../types.d.ts';

const local: StorageDriver<LocalStorageConfig> = {
  async fromConfig(section, ctx) {
    const { LocalFsStorage } = await import('../drivers/fs.ts');
    return LocalFsStorage.fromConfig(section, ctx);
  },
};

const s3: StorageDriver<S3StorageConfig> = {
  async fromConfig(section, ctx) {
    const { S3Storage } = await importDriver(
      () => import('../drivers/s3.ts'),
      's3',
      ['@aws-sdk/client-s3'],
      ctx.where,
    );
    return S3Storage.fromConfig(section, ctx);
  },
};

/** The built-in storage drivers by name; a host's driver of the same name wins over one. */
export const builtinStorage: Record<string, StorageDriver> = { local, s3 };

/** The parts of createResizer's `database` section in `where` (undefined without one). */
export async function mongoPartsOf(
  section: unknown,
  where: string,
): Promise<DatabaseParts | undefined> {
  if (section === undefined) {
    return undefined;
  }
  if (!isRecord(section) || section.driver !== 'mongo') {
    throw invalidConfig(`\`database\` in ${where} needs driver 'mongo'`);
  }
  const { MongoDatabase } = await import('../drivers/mongo/database.ts');
  return MongoDatabase.fromConfig(
    section as unknown as MongoDatabaseConfig,
    where,
  );
}

/**
 * The one task queue of `entries` (not empty, all on one driver): SqsTaskQueue, or the task queue
 * of the config's database, serving every name with its own timing.
 */
export async function taskQueueOf(
  entries: readonly QueueEntry[],
  ctx: {
    where: string; // the config that defines `queues`, as messages name it
    logger: ResizeLogger;
    database: () => Promise<DatabaseParts | undefined>; // the config's database parts, if any
  },
): Promise<TaskQueue> {
  const [first] = entries;
  if (first.section.driver === 'sqs') {
    const { SqsTaskQueue } = await importDriver(
      () => import('../drivers/sqs.ts'),
      'sqs',
      ['@aws-sdk/client-sqs'],
      `\`queues.${first.name}\` in ${ctx.where}`,
    );
    return SqsTaskQueue.fromConfig(
      entries as readonly QueueEntry<SqsQueueConfig>[],
      ctx,
    );
  }
  const database = await ctx.database();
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
