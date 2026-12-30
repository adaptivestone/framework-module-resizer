// FrameworkResizer: a Resizer wired from the framework app. The core takes every part explicitly;
// this subclass reads them from the config files through the same factory as createResizer, so a
// framework host's src/resizer.ts holds only behaviour (pipelines, hooks):
// - config: the image settings of the Resizer's file (`configName`, default 'resize'), merged
//   over the package defaults;
// - media: FrameworkMediaStore (the app's media model, `mediaModelName` in that file);
// - storage: that file's `storage` section, through its driver ('local', 's3', or one the host
//   registers in `drivers`);
// - queueName and tasks: that file's `queue` names one of the `queues` in src/config/resize.ts (no
//   `queue`: 'default' when there are queues, else inline only; false: inline only). The task queue
//   holds every queue of the file, and every FrameworkResizer shares it;
// - locks: FrameworkLockStore (the framework's own Lock model) beside a task queue that takes gate
//   locks (SQS); none beside the database queue, which keeps the gate in its task rows, and none
//   for an inline-only Resizer;
// - coordination: `coordination` in src/config/resize.ts, which the core validates;
// - logger: the app's;
// - metrics: a LogMetrics on that logger, whose open window is written on the app's `shutdown`.
// Options win over the config files. Every part is built on first use: nothing is read from the
// app before, and an AWS package (an optional peer) is imported by the first call that needs it.

import type { DriverRegistry } from '../contracts/drivers.ts';
import type { LockStore } from '../contracts/locks.ts';
import type { MediaStore } from '../contracts/media.ts';
import type { ResizeStorage } from '../contracts/storage.ts';
import type { TaskQueue } from '../contracts/taskQueue.ts';
import {
  configuredOptions,
  type ConfigSource as FactorySource,
} from '../factory/createResizer.ts';
import { LogMetrics } from '../metrics.ts';
import { Resizer, type ResizerOptions } from '../resizer.ts';
import type {
  CoordinationOptions,
  FrameworkResizeConfig,
  ResizeLogger,
  ResizeProfile,
} from '../types.d.ts';
import { appLogger, flushAtShutdown } from './app.ts';
import {
  type ConfigSource,
  configFile,
  getProcessConfig,
  getResizeConfig,
  resolveFrameworkConfig,
  sourceName,
} from './config.ts';
import { frameworkDatabase } from './database.ts';

// Process-wide sections are read from src/config/resize.ts, never the config option.
type ResizerConfig<D extends DriverRegistry> = Omit<
  FrameworkResizeConfig<D>,
  'queues' | 'worker' | 'coordination'
> & { queues?: never; worker?: never; coordination?: never };

export interface FrameworkResizerOptions<
  // biome-ignore lint/complexity/noBannedTypes: `{}` is the empty registry, the default when a host registers no driver
  D extends DriverRegistry = {},
> extends Omit<
    ResizerOptions,
    | 'register'
    | 'config'
    | 'storage'
    | 'media'
    | 'locks'
    | 'tasks'
    | 'coordination'
    | 'logger'
    | 'queueName'
  > {
  configName?: string; // the config file this Resizer reads; default 'resize'
  // The queue name of this Resizer's tasks, readable at once; default: the config file's `queue`
  // ('default' when it has none).
  queueName?: string;
  // The host's storage drivers by name, which a config's `storage` can then name ('local' and 's3'
  // are built in; a host driver of the same name replaces one).
  drivers?: D;
  config?: ResizerConfig<D>; // an explicit config instead of reading `configName`
  // default: built from the config's `storage`; a function is called once, on first use
  storage?: ResizeStorage | (() => ResizeStorage);
  media?: MediaStore; // default: FrameworkMediaStore over the config's `mediaModelName`
  // default: FrameworkLockStore (the framework's Lock model) beside a task queue that takes gate
  // locks (SQS); none beside the database queue or without a task queue
  locks?: LockStore;
  // default: the task queue of the `queues` in src/config/resize.ts; `false` = inline only,
  // whatever the config says. Given here, the queue is not chosen from `queues`, but a
  // src/config/resize.ts that exists is still validated whole when `coordination` is read from it.
  tasks?: TaskQueue | false;
  coordination?: CoordinationOptions; // default: `coordination` in src/config/resize.ts
  logger?: ResizeLogger; // default: the app logger
}

// The registry key of the task queue every FrameworkResizer in the process shares.
const SHARED_QUEUES = 'framework:queues';

/**
 * A Resizer wired from the framework app and its config files. Import `src/resizer.ts` anywhere,
 * even before the framework is initialized: the config, models and drivers are read on first use.
 * Call `await resizer.verify()` after `Server.init()` to check everything at boot.
 */
export class FrameworkResizer<
  // biome-ignore lint/complexity/noBannedTypes: `{}` is the empty registry, the default when a host registers no driver
  D extends DriverRegistry = {},
  const Name extends string = string,
> extends Resizer<Name> {
  constructor(
    opts: FrameworkResizerOptions<D> & {
      profiles?: Readonly<Record<Name, ResizeProfile>>;
    } = {},
  ) {
    const { configName = 'resize', config, drivers, logger, ...rest } = opts;
    const options = configuredOptions(frameworkSource(configName, config), {
      ...rest,
      drivers,
      logger: logger ?? appLogger,
      // Only an option left out takes the default: any other value, null included, goes to the
      // core's check.
      metrics:
        rest.metrics === undefined
          ? new LogMetrics(logger ?? appLogger)
          : rest.metrics,
      // One task queue per process, built with the app logger, never one Resizer's.
      shareQueues: SHARED_QUEUES,
      queueLogger: appLogger,
    });
    super({ ...options, register: true });
  }

  protected override onServicesBuilt(): void {
    try {
      flushAtShutdown(this.metrics);
    } catch {
      // No app yet, or a fake one: nothing to listen on, and a first call must not fail for it.
    }
  }
}

/**
 * The config source of a FrameworkResizer: its own sections from its file (or the `config`
 * option, checked now), and the process-wide ones from src/config/resize.ts.
 */
function frameworkSource(
  configName: string,
  config: object | undefined,
): FactorySource {
  const source: ConfigSource = { configName, explicit: config !== undefined };
  const explicit =
    config === undefined ? undefined : resolveFrameworkConfig(config, source);
  return {
    own: () => explicit ?? getResizeConfig(configName),
    process: () => {
      const { queues, coordination } = getProcessConfig();
      return { queues: [...queues.values()], coordination };
    },
    database: () =>
      frameworkDatabase(
        configName,
        config as FrameworkResizeConfig | undefined,
      ),
    ...(explicit ? { eager: true as const } : {}),
    where: {
      own: sourceName(source),
      process: configFile('resize'),
      queuesIn: 'src/config/resize.ts',
    },
    storageAdvice: 'or pass `storage` to new FrameworkResizer()',
  };
}
