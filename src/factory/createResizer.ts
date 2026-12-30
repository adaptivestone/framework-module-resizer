// createResizer: a whole Resizer from one config object. The config holds the image settings
// (merged over the package defaults) and the sections `storage`, `database`, `queue`, `queues` and
// `coordination`; a section names its driver, a built-in one (src/factory/builtins.ts) or, for the
// storage, one the host registers in `drivers`. The public factory verifies the complete instance.
// configuredOptions turns any config source into Resizer options; the framework adapter passes it
// a source over its config files.

import type {
  DatabaseParts,
  DriverContext,
  DriverRegistry,
  QueueEntry,
  StorageDriver,
} from '../contracts/drivers.ts';
import type { LockStore } from '../contracts/locks.ts';
import type { MediaStore } from '../contracts/media.ts';
import type { ResizeStorage } from '../contracts/storage.ts';
import type { TaskQueue } from '../contracts/taskQueue.ts';
import { ResizeConfigError, ResizeSetupError } from '../errors.ts';
import { invalidConfig, isRecord } from '../helpers/checks.ts';
import { Resizer, type ResizerOptions, sharedPart } from '../resizer.ts';
import type {
  CoordinationOptions,
  ProfileCatalog,
  ResizeConfigInput,
  ResizeLogger,
} from '../types.d.ts';
import { builtinStorage, mongoPartsOf, taskQueueOf } from './builtins.ts';
import { chooseLane, type Lane } from './lane.ts';
import { driverChoice, resolveQueueEntries } from './queues.ts';
import type { ResizerConfig } from './types.ts';

/** The options of createResizer: every Resizer option, storage drivers, and parts in code. */
export interface CreateResizerOptions<
  // biome-ignore lint/complexity/noBannedTypes: `{}` is the empty registry, the default when a host registers no driver
  D extends DriverRegistry = {},
> extends Omit<
    ResizerOptions,
    | 'config'
    | 'storage'
    | 'media'
    | 'locks'
    | 'tasks'
    | 'coordination'
    | 'queueName'
    | 'register'
  > {
  // The host's storage drivers by name; each must have a fromConfig function. One under a built-in
  // name ('local', 's3') replaces that one.
  drivers?: D;
  storage?: ResizeStorage; // default: built from the config's `storage`
  media?: MediaStore; // default: the media store of the config's `database`
  // default: the lock store of the config's `database`, beside a task queue that takes gate locks
  locks?: LockStore;
  // default: the task queue of the config's `queues`; false: inline only, whatever the config says
  tasks?: TaskQueue | false;
  coordination?: CoordinationOptions; // default: the config's `coordination`
  queueName?: string; // default: the config's `queue`
}

/** The sections that belong to one Resizer. */
interface OwnSections {
  image: unknown; // the image settings, before the merge over the package defaults
  storage?: unknown;
  queue?: unknown;
}

/** The sections a config source may share between Resizers. */
export interface ProcessSections {
  queues: readonly QueueEntry[]; // resolved and checked by resolveQueueEntries
  coordination: CoordinationOptions | null | undefined; // as the config holds it
}

/** Where configuredOptions reads a config from. */
export interface ConfigSource {
  own(): OwnSections;
  process(): ProcessSections; // read only when needed: the lane, or `coordination`
  // The database parts, if any; called on first need.
  database(): DatabaseParts | undefined | Promise<DatabaseParts | undefined>;
  // own() can be read at construction: the image settings are merged and validated then.
  eager?: true;
  // The database parts when they exist already: `media` (and `locks` beside a task queue in code)
  // are then readable at once.
  parts?: DatabaseParts;
  where: {
    own: string; // the Resizer's config, as messages name it
    process: string; // the config of `queues` and `coordination`, as messages name it
    queuesIn?: string; // how the queue-name messages name that config (default: `process`)
  };
  // The end of the RESIZE_CONFIG_STORAGE_MISSING message: how else to give the storage, e.g.
  // "or pass `storage` to createResizer()".
  storageAdvice: string;
}

/** What configuredOptions takes beyond the createResizer options. */
export interface ConfiguredOptions
  extends CreateResizerOptions<DriverRegistry> {
  // The key of the task queue in the process registry, shared by every Resizer of the source;
  // default: kept by this Resizer alone.
  shareQueues?: string;
  queueLogger?: ResizeLogger; // the task queue's logger; default: `logger`
}

const WHERE = 'the config passed to createResizer()';

export async function createResizer<
  // biome-ignore lint/complexity/noBannedTypes: default empty driver registry
  D extends DriverRegistry = {},
  const P extends ProfileCatalog = ProfileCatalog,
>(
  config: ResizerConfig<D> | (() => ResizerConfig<D>),
  opts?: CreateResizerOptions<D> & { profiles?: P },
): Promise<Resizer<keyof P & string>> {
  const instance = buildLazyResizer(config, opts);
  await instance.verify();
  return instance;
}

const hasMethods = (value: unknown, methods: readonly string[]): boolean =>
  isRecord(value) && methods.every((m) => typeof value[m] === 'function');

const driverInvalid = (message: string): ResizeSetupError =>
  new ResizeSetupError(`resize: ${message}`, {
    code: 'RESIZE_DRIVER_INVALID',
    retryable: false,
  });

const mediaRequired = (where: string): ResizeSetupError =>
  new ResizeSetupError(
    `resize: \`media\` is required — set database: { driver: 'mongo', connection, mediaModel } in ${where}, or pass \`media\` in the options`,
    { code: 'RESIZE_MEDIA_REQUIRED' },
  );

/**
 * Build a Resizer from one config: an object, checked now (its image settings merged over the
 * package defaults and validated, its `queues` entries resolved), or a function, called on first
 * use. Every part is built on first use from its section; options given in code win over the
 * config.
 */
// biome-ignore lint/complexity/noBannedTypes: `{}` is the empty registry, the default when a host registers no driver
export function buildLazyResizer<D extends DriverRegistry = {}>(
  config: ResizerConfig<D> | (() => ResizerConfig<D>),
  opts: CreateResizerOptions<D> = {},
): Resizer {
  return new Resizer(configuredOptions(sourceOf(config), opts));
}

/** The config split into its sections. */
interface Split {
  own: OwnSections;
  process: ProcessSections;
  database: unknown;
}

/** The config source of createResizer: one config, read once (a function on first use). */
function sourceOf(config: unknown): ConfigSource {
  let split: Split | undefined;
  const read = (): Split => {
    split ??= splitConfig(typeof config === 'function' ? config() : config);
    return split;
  };
  const lazy = typeof config === 'function';
  if (!lazy) {
    read();
  }
  return {
    own: () => read().own,
    process: () => read().process,
    database: () => mongoPartsOf(read().database, WHERE),
    ...(lazy ? {} : { eager: true as const }),
    where: { own: WHERE, process: WHERE },
    storageAdvice: 'or pass `storage` to createResizer()',
  };
}

function splitConfig(value: unknown): Split {
  if (!isRecord(value)) {
    throw invalidConfig(`${WHERE} must be an object`);
  }
  if ('profiles' in value) {
    throw invalidConfig(
      'move profiles to the second argument of createResizer(config, options)',
    );
  }
  const { storage, database, queue, queues, coordination, ...image } = value;
  return {
    own: { image, storage, queue },
    process: {
      queues: resolveQueueEntries(queues, WHERE),
      coordination: coordination as CoordinationOptions | null | undefined,
    },
    database,
  };
}

/**
 * The Resizer options of `source`, with `opts` winning over it. The host's drivers are checked
 * now (RESIZE_DRIVER_INVALID), before the Resizer claims its name. Each part is a function the
 * Resizer calls on first use: the storage through the driver its section names, the media store
 * and the locks from the database parts, the task queue from `queues`.
 */
export function configuredOptions(
  source: ConfigSource,
  opts: ConfiguredOptions,
): ResizerOptions {
  const {
    drivers: hostDrivers,
    storage,
    media,
    locks,
    tasks,
    coordination,
    queueName,
    shareQueues,
    queueLogger,
    ...rest
  } = opts;
  const drivers = storageDriversOf(hostDrivers);
  const logger = rest.logger ?? console;
  const { where } = source;
  const ownCtx: DriverContext = { logger, where: where.own };

  // The own sections, with the storage section's driver checked once per object read.
  let checkedOwn: OwnSections | undefined;
  const readOwn = (): OwnSections => {
    const own = source.own();
    if (own !== checkedOwn) {
      if (own.storage !== undefined) {
        selected(own.storage, drivers, where.own);
      }
      checkedOwn = own;
    }
    return own;
  };
  // The queue of this Resizer's tasks, chosen once; a choice that fails is made again next time.
  let lane: Lane<QueueEntry> | undefined;
  const readLane = (): Lane<QueueEntry> => {
    lane ??= chooseLane({
      resizer: rest.name ?? 'default',
      where: where.own,
      queuesIn: where.queuesIn ?? where.process,
      option: queueName,
      file: readOwn().queue,
      fromCode: tasks !== undefined,
      queues: () =>
        new Map(source.process().queues.map((entry) => [entry.name, entry])),
    });
    return lane;
  };

  // The database parts, built once; a failed build is built again on the next need.
  let building: Promise<DatabaseParts | undefined> | undefined;
  const databaseParts = (): Promise<DatabaseParts | undefined> => {
    building ??= (async () =>
      source.parts ?? (await source.database()))().catch((err: unknown) => {
      building = undefined;
      throw err;
    });
    return building;
  };
  const mediaOfParts = async (): Promise<MediaStore> => {
    const parts = await databaseParts();
    if (!parts) {
      throw mediaRequired(where.own);
    }
    return parts.media;
  };

  // The task queue of `queues`, built once (in the process registry with `shareQueues`).
  const buildQueue = () =>
    taskQueueOf(source.process().queues, {
      where: where.process,
      logger: queueLogger ?? logger,
      database: databaseParts,
    });
  let ownQueue: Promise<TaskQueue> | undefined;
  const tasksPart = async (): Promise<TaskQueue | undefined> => {
    if (!readLane().entry) {
      return undefined;
    }
    if (shareQueues) {
      return sharedPart(shareQueues, buildQueue);
    }
    ownQueue ??= buildQueue().catch((err: unknown) => {
      ownQueue = undefined;
      throw err;
    });
    return ownQueue;
  };
  const locksOf = async (
    queue: TaskQueue | undefined,
  ): Promise<LockStore | undefined> =>
    queue && !queue.gatesByTask ? (await databaseParts())?.locks : undefined;

  const imageOf = (own: OwnSections): ResizeConfigInput =>
    own.image as ResizeConfigInput;
  return {
    ...rest,
    // A config read at construction has its storage driver checked then too, even when the
    // storage is given in code.
    config: source.eager ? imageOf(readOwn()) : () => imageOf(readOwn()),
    storage:
      storage ??
      (() =>
        storageOf(readOwn().storage, drivers, ownCtx, source.storageAdvice)),
    media: media ?? source.parts?.media ?? mediaOfParts,
    locks:
      locks ??
      (tasks === false
        ? undefined
        : tasks && source.parts
          ? tasks.gatesByTask
            ? undefined
            : source.parts.locks
          : async () => locksOf(tasks || (await tasksPart()))),
    ...(tasks === false ? {} : { tasks: tasks ?? tasksPart }),
    // Only `undefined` takes the defaults: null and any other value go to the core, which
    // validates them.
    coordination:
      coordination ??
      (() => {
        const value = source.process().coordination;
        return (value === undefined ? {} : value) as CoordinationOptions;
      }),
    // A name given in code is readable at once; one from the config once the Resizer is used.
    queueName: queueName ?? (() => readLane().queueName),
  };
}

/** The built-in storage drivers with the host's over them; each host driver checked. */
function storageDriversOf(host: unknown): Record<string, StorageDriver> {
  if (host === undefined) {
    return builtinStorage;
  }
  if (!isRecord(host)) {
    throw driverInvalid(
      '`drivers` must be an object: { storage: { <name>: <driver> } }',
    );
  }
  const other = Object.keys(host).find((kind) => kind !== 'storage');
  if (other !== undefined) {
    throw driverInvalid(
      `\`drivers.${other}\` is not a driver kind — \`drivers\` holds storage drivers only; pass a queue of your own as \`tasks\`, a media store as \`media\``,
    );
  }
  const own = host.storage ?? {};
  if (!isRecord(own)) {
    throw driverInvalid(
      '`drivers.storage` must be an object of storage drivers by name',
    );
  }
  for (const [name, driver] of Object.entries(own)) {
    checkDriver(driver, name);
  }
  return { ...builtinStorage, ...own } as Record<string, StorageDriver>;
}

/** A driver is anything with a fromConfig function: a class with a static one, or an object. */
function checkDriver(driver: unknown, name: string): void {
  const value = driver as Record<string, unknown> | null;
  const shaped =
    (typeof driver === 'object' || typeof driver === 'function') &&
    driver !== null;
  if (!shaped || typeof value?.fromConfig !== 'function') {
    throw driverInvalid(
      `\`drivers.storage.${name}\` needs a fromConfig function (a class with a static fromConfig, or an object with one)`,
    );
  }
}

/** The driver `section` names among `drivers`, or RESIZE_CONFIG_INVALID listing the names. */
function selected<T>(
  section: unknown,
  drivers: Record<string, T>,
  where: string,
): [string, T] {
  const name = isRecord(section) ? section.driver : undefined;
  if (typeof name !== 'string' || !Object.hasOwn(drivers, name)) {
    throw invalidConfig(
      `\`storage\` in ${where} needs driver ${driverChoice(Object.keys(drivers))}`,
    );
  }
  return [name, drivers[name]];
}

/** The storage of `section` through its driver; no section is RESIZE_CONFIG_STORAGE_MISSING. */
async function storageOf(
  section: unknown,
  drivers: Record<string, StorageDriver>,
  ctx: DriverContext,
  advice: string,
): Promise<ResizeStorage> {
  if (section === undefined) {
    throw new ResizeConfigError(
      `resize config: \`storage\` is missing — set storage: { driver: 'local', rootDir, publicBaseUrl } (or driver 's3') in ${ctx.where}, ${advice}`,
      { code: 'RESIZE_CONFIG_STORAGE_MISSING' },
    );
  }
  const [name, driver] = selected(section, drivers, ctx.where);
  const built: unknown = await driver.fromConfig(
    section as { driver: string },
    ctx,
  );
  if (!hasMethods(built, ['upload', 'download', 'publicUrl'])) {
    throw driverInvalid(
      `\`drivers.storage.${name}\` (\`storage\` in ${ctx.where}) built something that is not a storage (upload, download and publicUrl)`,
    );
  }
  return built as ResizeStorage;
}
