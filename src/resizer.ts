// The constructor-wired public surface: every driver is injected in ONE visible options literal
// at construction and fixed for the process lifetime — no register-call sequence. The Resizer
// holds its named pipelines (src/pipelines.ts) and its hook bus (src/hooks.ts), and registers
// itself by name in the process registry below. It is the composition root: the first use builds
// the services from the parts, and no service receives the Resizer.
// Each Resizer owns its config and logger, both passed in explicitly: the core never
// reads a framework app. Framework hosts use FrameworkResizer (src/framework/resizer.ts), which
// builds every part from the app's config file.
import { Catalog } from './catalog.ts';
import { deleteRefs, hasDelete, refKey } from './cleanup.ts';
import { defaultCoordination } from './config/resize.ts';
import type { SourceDecoder } from './contracts/decoder.ts';
import type { ImageEngine } from './contracts/engine.ts';
import type { HookName, HookSignatures, HookTaps } from './contracts/hooks.ts';
import type { LockStore } from './contracts/locks.ts';
import type { MediaStore } from './contracts/media.ts';
import type { ResizeMetrics } from './contracts/metrics.ts';
import type { Pipeline } from './contracts/pipeline.ts';
import type { ResizeStorage } from './contracts/storage.ts';
import type { TaskQueue } from './contracts/taskQueue.ts';
import {
  type Coordination,
  fillCoordination,
  type TaskCoordination,
} from './coordination.ts';
import { createDecoderSet, type DecoderSet } from './decoderSet.ts';
import { Dispatcher } from './dispatcher.ts';
import { createEngine } from './engineCheck.ts';
import {
  ResizeConfigError,
  ResizeMediaError,
  ResizeSetupError,
} from './errors.ts';
import { logNeverThrow } from './helpers/log.ts';
import { HookBus } from './hooks.ts';
import { previewScope, requireMediaId } from './images.ts';
import { boundMetrics, isMetrics, LogMetrics } from './metrics.ts';
import { PipelineRegistry } from './pipelines.ts';
import { describeRef } from './previewRecorder.ts';
import { Processor } from './processor.ts';
import { ProfileOperations, previewReport } from './profileOperations.ts';
import { Registry } from './registry.ts';
import { resolveImageConfig } from './resizeConfig.ts';
import { timingOf } from './timing.ts';
import type {
  AdoptOriginalOpts,
  CoordinationOptions,
  EnsureOptions,
  InvalidateOpts,
  LazyPart,
  MediaInput,
  MediaLike,
  Original,
  PreviewReport,
  ProfileCatalog,
  ProfileRead,
  ProfileResult,
  ResizeConfig,
  ResizeConfigInput,
  ResizeLogger,
  ResizeProfile,
  StorageRef,
  UploadOriginalOpts,
} from './types.d.ts';
import { Uploader } from './uploader.ts';

// ---------------------------------------------------------------------------
// Constructor options. `storage` and `media` are required — both modes need them, so a missing
// driver is a boot-time type/throw error, not a runtime degradation. `tasks` is optional
// (inline-only hosts omit it), and `locks` is required beside a task queue without gatesByTask
// (e.g. SqsTaskQueue): such a queue cannot keep the gate of a media, pipeline and queue itself, so
// the gate is a lock in this store.
// ---------------------------------------------------------------------------

export interface ResizerOptions {
  profiles?: ProfileCatalog;
  /** Framework discovery is opt-in for explicitly wired instances. */
  register?: boolean;
  name?: string; // registry key; default 'default'
  // Image settings over the package defaults, or a function returning them, called and validated
  // on first use (the framework adapter reads its config file lazily). Nested keys are optional.
  config?: ResizeConfigInput | (() => ResizeConfigInput);
  logger?: ResizeLogger; // default: console
  // Where reads, uploads, variants and task outcomes are reported; default: new LogMetrics(logger),
  // one summary line per window and one line per task outcome. new NoopMetrics() turns it off.
  metrics?: ResizeMetrics;
  storage: ResizeStorage | LazyPart<ResizeStorage>; // REQUIRED: files (originals, previews)
  media: MediaStore | LazyPart<MediaStore>; // REQUIRED: media documents and their previews
  // Locks for queued work, e.g. mongoParts(…).locks. Required beside a task queue without
  // gatesByTask, which takes one gate lock per media, pipeline and queue it queues. Inline-only
  // hosts may omit it.
  locks?: LockStore | LazyPart<LockStore | undefined>;
  // Queued work (ensure, lazy reads, the worker): where tasks wait, e.g. mongoParts(…).tasks or
  // an SqsTaskQueue. Omit (or return undefined) for inline-only hosts.
  tasks?: TaskQueue | LazyPart<TaskQueue | undefined>;
  // How queued work is coordinated (`gateTtlMs`, `cooldownMs`; missing values default), or a
  // function returning it. Read only beside a task queue, when the Resizer sets it up (a function
  // is called then, and again only after a failed set-up), and validated then; an inline-only
  // Resizer never reads it.
  coordination?: CoordinationOptions | (() => CoordinationOptions);
  // The queue name of this Resizer's tasks (default 'default'), or a function returning it, which
  // is called once on first use, before the task queue is set up (the framework adapter reads it
  // from its config file).
  queueName?: string | (() => string);
  pipelines?: Record<string, Pipeline>; // the named pipelines, fixed at construction
  decoders?: SourceDecoder[]; // asked before the built-in Sharp and SVG decoders; FrameworkResizer passes it through
  engine?: ImageEngine; // resizes and encodes; default SharpEngine. Pass it in every process that renders or calls verify(). Profile recipes include its id.
  // Initial taps — each name infers its typed signature (single fn or array); hook() adds more.
  hooks?: HookTaps;
  // Delete the preview files this Resizer's writes leave unreferenced (default: the config's
  // `cleanup`, else false).
  cleanup?: boolean;
}

// Constructed Resizers by name (see src/registry.ts).
const registry = new Registry<Resizer>();

// What the worker and the tests need of a Resizer beyond its public methods. The class sets these:
// it alone can read its private services and parts. Internal: the main entry exports none of them,
// and they may change in any release.

/** The processor of queued tasks and inline renders. */
export let processorOf: (resizer: Resizer) => Processor;

/** The guarded metrics sink: labelled with the Resizer, its labels bounded, never throwing. */
export let metricsOf: (resizer: Resizer) => ReturnType<typeof boundMetrics>;

/**
 * The validated `cooldownMs` and `gateTtlMs` (the defaults without a task queue it can use) and the
 * lock store.
 */
export let taskCoordinationOf: (resizer: Resizer) => TaskCoordination;

/**
 * The checks of verify() that need no queue name. It reads no timing. A lock store already in
 * `verified` is skipped, and one that passes is added, so a shared one is checked once.
 */
export let verifyServicesOf: (
  resizer: Resizer,
  verified?: Set<object>,
) => Promise<void>;

/** The checks of verify() for the queue name `queue`; `verified` as in verifyServicesOf(). */
export let verifyQueueOf: (
  resizer: Resizer,
  queue: string,
  verified?: Set<object>,
) => Promise<void>;

/**
 * Run `part.verify()` unless `verified` already holds `part`, and record it once it passes. The
 * worker passes one set for its whole start, so a task queue or a lock store that several Resizers
 * share is checked once; verify() passes none and checks every part of its own.
 */
async function verifyPart(
  part: { verify?(): void | Promise<void> } | undefined,
  verified: Set<object> | undefined,
): Promise<void> {
  if (!part || verified?.has(part)) {
    return;
  }
  await part.verify?.();
  verified?.add(part);
}

interface Parts {
  storage: ResizeStorage;
  media: MediaStore;
  locks: LockStore | undefined;
  tasks: TaskQueue | undefined;
}

// What the Resizer's methods run on, built once on first use from the parts and the validated
// config. Dispatch is looked up lazily so it can recover after a queue failure.
interface Services {
  operations: ProfileOperations;
  catalog: Catalog;
  uploader: Uploader;
  processor: Processor;
}

// Why a Resizer with a task queue has no Dispatcher; `message` tells a new failure from the last.
interface QueueFailure {
  error: unknown;
  message: string;
}

// How framework hosts get the parts below filled in from their app.
const FRAMEWORK_HINT =
  "framework hosts: use new FrameworkResizer() from '@adaptivestone/framework-module-resize/framework.js'";

const storageRequired = () =>
  new ResizeSetupError(
    'resize: `storage` is required — construct `new Resizer({ storage: … })` with a ResizeStorage driver (e.g. new S3Storage({ … })); both the read path (publicUrl) and the worker (download/upload) need it',
    { code: 'RESIZE_STORAGE_REQUIRED' },
  );

const mediaRequired = () =>
  new ResizeSetupError(
    `resize: \`media\` is required — it loads media documents and records their previews (e.g. the parts of mongoParts(connection, { mediaModel })); ${FRAMEWORK_HINT}`,
    { code: 'RESIZE_MEDIA_REQUIRED' },
  );

/** `name` when it is a non-empty string; else RESIZE_QUEUE_INVALID. */
function validQueueName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new ResizeSetupError(
      'resize: `queueName` must be a non-empty string',
      { code: 'RESIZE_QUEUE_INVALID' },
    );
  }
  return name;
}

const locksRequired = (name: string) =>
  new ResizeSetupError(
    `resize: Resizer '${name}' has a task queue without gatesByTask (e.g. SqsTaskQueue) but no \`locks\` — it takes one gate lock per media, pipeline and queue it queues (e.g. the locks of mongoParts(connection, { mediaModel })); ${FRAMEWORK_HINT}`,
    { code: 'RESIZE_LOCKS_REQUIRED' },
  );

/**
 * A named Resizer: config, drivers, pipelines and hooks. Most hosts construct one
 * (named 'default'); a host that needs different storage, media models or formats constructs
 * more, each under its own name. Drivers are fixed at construction: objects, or synchronous
 * functions called once on first use.
 */
export class Resizer<Name extends string = string> {
  readonly registered: boolean;
  readonly #profiles?: ProfileCatalog;
  readonly name: string;
  // The queue name: given as a string, set at construction; given as a function, set on first use.
  readonly #queueNameSource: () => string;
  #queueName: string | undefined;
  readonly #config: () => ResizeConfigInput;
  #resolvedConfig: ResizeConfig | undefined;
  readonly logger: ResizeLogger;
  // The host's metrics sink (or the default LogMetrics), and the guarded view of it that labels
  // every call with this Resizer and never throws.
  readonly #metrics: ResizeMetrics;
  readonly #boundMetrics: ReturnType<typeof boundMetrics>;
  // The drivers as given, and the ones built so far: a part given as a function is built on its
  // first use, and a build that throws runs again on the next.
  readonly #sources: Pick<ResizerOptions, keyof Parts>;
  readonly #parts: Partial<Parts> = {};
  readonly #coordinationSource: ResizerOptions['coordination'];
  readonly #pipelines: PipelineRegistry;
  readonly #hooks: HookBus;
  // The decoders that read originals, built once: the Processor renders every task through them.
  readonly #decoders: DecoderSet;
  // The pixel work after the decode: resizing and encoding.
  readonly #engine: ImageEngine;
  #builtServices: Services | undefined;
  // A Resizer with a task queue: its Dispatcher, or why it could not be built (each call retries).
  #dispatcher: Dispatcher | undefined;
  #queueFailure: QueueFailure | undefined;
  // The validated coordination, kept with the Dispatcher it was built for.
  #coordination: Coordination | undefined;
  // The `cleanup` option, which wins over the config's; and whether verify() has warned that
  // cleanup is on over a storage without delete.
  readonly #cleanupOption: boolean | undefined;
  #warnedNoDelete = false;

  static {
    processorOf = (resizer) => resizer.#services().processor;
    metricsOf = (resizer) => resizer.#boundMetrics;
    taskCoordinationOf = (resizer) => {
      resizer.#services();
      return {
        cooldownMs:
          resizer.#coordination?.cooldownMs ?? defaultCoordination.cooldownMs,
        gateTtlMs:
          resizer.#coordination?.gateTtlMs ?? defaultCoordination.gateTtlMs,
        locks: resizer.locks,
      };
    };
    verifyServicesOf = (resizer, verified) => resizer.#verifyServices(verified);
    verifyQueueOf = (resizer, queue, verified) =>
      resizer.#verifyQueue(queue, verified);
  }

  constructor(
    opts: ResizerOptions & { profiles?: Readonly<Record<Name, ResizeProfile>> },
  ) {
    // Runtime validation of the required parts (`storage` here, `media` below): the type system
    // enforces them for TS hosts, but a JS host or a half-filled scaffold would otherwise fail with
    // a downstream TypeError at the first publicUrl/download — throw a NAMED error at construction.
    if (!opts?.storage) {
      throw storageRequired();
    }
    const name = opts.name ?? 'default';
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new ResizeSetupError('resize: `name` must be a non-empty string', {
        code: 'RESIZE_NAME_INVALID',
      });
    }
    // The option was renamed: an old `queue` would otherwise be ignored and every task would go to
    // 'default' without a word.
    if (Object.hasOwn(opts, 'queue')) {
      throw new ResizeSetupError('resize: `queue` is now `queueName`', {
        code: 'RESIZE_QUEUE_INVALID',
      });
    }
    const queueName = opts.queueName ?? 'default';
    if (typeof queueName === 'function') {
      this.#queueNameSource = queueName;
    } else {
      this.#queueName = validQueueName(queueName);
      this.#queueNameSource = () => queueName;
    }
    // The core takes every part explicitly; it never reads a framework app.
    if (!opts.media) {
      throw mediaRequired();
    }
    // Checked by shape, not class: a sink from a duplicate package copy or a plain object works.
    if (opts.metrics !== undefined && !isMetrics(opts.metrics)) {
      throw new ResizeSetupError(
        'resize: `metrics` must have count() and timing() functions — e.g. new LogMetrics(logger) or new NoopMetrics()',
        { code: 'RESIZE_METRICS_INVALID', retryable: false },
      );
    }
    if (opts.cleanup !== undefined && typeof opts.cleanup !== 'boolean') {
      throw new ResizeConfigError('resize: `cleanup` must be true or false', {
        code: 'RESIZE_CONFIG_INVALID',
      });
    }
    this.#cleanupOption = opts.cleanup;
    // Validate before registering, so a bad config never claims the name and a corrected
    // retry succeeds.
    const config = opts.config === undefined ? {} : opts.config;
    if (typeof config === 'function') {
      this.#config = config;
    } else {
      this.#resolvedConfig = resolveImageConfig(config);
      this.#config = () => config;
    }
    this.logger = opts.logger ?? console;
    this.name = name;
    this.#metrics = opts.metrics ?? new LogMetrics(this.logger);
    // A pipeline name the host never registered is unbounded: it is labelled 'unregistered'.
    this.#boundMetrics = boundMetrics(this.#metrics, {
      resizer: name,
      logger: this.logger,
      pipelineLabel: (pipeline) =>
        this.hasPipeline(pipeline) ? pipeline : 'unregistered',
    });
    // erasableSyntaxOnly: no parameter properties — assign fields explicitly.
    this.#sources = {
      storage: opts.storage,
      media: opts.media,
      locks: opts.locks,
      tasks: opts.tasks,
    };
    this.#coordinationSource = opts.coordination;
    this.#profiles = opts.profiles;
    this.#pipelines = new PipelineRegistry(opts.pipelines);
    // The host's decoders are checked here (RESIZE_DECODER_INVALID), before the name is registered.
    this.#decoders = createDecoderSet(opts.decoders);
    // The same for the engine (RESIZE_ENGINE_INVALID).
    this.#engine = createEngine(opts.engine);
    this.#hooks = new HookBus({
      logger: this.logger,
      taps: opts.hooks,
    });
    // Last, so a rejected construction never claims the name; a taken name throws
    // RESIZE_DUPLICATE_RESIZER.
    this.registered = opts.register ?? false;
    if (this.registered) {
      registry.register(this);
    }
  }

  /**
   * Register a tap — `fn` is inferred from `name` via HookSignatures. Multiple taps per name are
   * allowed; registration order is preserved.
   */
  hook<N extends HookName>(name: N, fn: HookSignatures[N]): void {
    this.#hooks.add(name, fn);
  }

  /**
   * The part `name`: an object as given; a function is called on first use and its result kept.
   * A function that throws, or returns nothing for `storage` or `media`, is called again on the
   * next use. A promise is RESIZE_DRIVER_INVALID: a part is built synchronously.
   */
  #part<K extends keyof Parts>(name: K): Parts[K] {
    if (!(name in this.#parts)) {
      const source = this.#sources[name];
      const built = typeof source === 'function';
      const value = built ? source() : source;
      if (built && typeof (value as { then?: unknown })?.then === 'function') {
        throw new ResizeSetupError(
          `resize: the \`${name}\` function of Resizer '${this.name}' returned a promise — return the ${name} itself: build it synchronously and let it connect on first use`,
          { code: 'RESIZE_DRIVER_INVALID', retryable: false },
        );
      }
      if (!value && name === 'storage') {
        throw storageRequired();
      }
      if (!value && name === 'media') {
        throw mediaRequired();
      }
      this.#parts[name] = (value ?? undefined) as Parts[K];
    }
    return this.#parts[name] as Parts[K];
  }

  /** Files: originals and previews. */
  get storage(): ResizeStorage {
    return this.#part('storage');
  }

  /** Media documents and their previews. */
  get media(): MediaStore {
    return this.#part('media');
  }

  /** Locks for queued work (undefined: inline only). */
  get locks(): LockStore | undefined {
    return this.#part('locks');
  }

  /** Where tasks wait (undefined: inline only). */
  get tasks(): TaskQueue | undefined {
    return this.#part('tasks');
  }

  /** The queue name of this Resizer's tasks: a call without its own `queue` queues there. */
  get queueName(): string {
    // Given as a function, it is read on first use; an invalid one is read again next time.
    this.#queueName ??= validQueueName(this.#queueNameSource());
    return this.#queueName;
  }

  /** The metrics sink: the `metrics` option as given, or the default LogMetrics on `logger`. */
  get metrics(): ResizeMetrics {
    return this.#metrics;
  }

  /**
   * Build the parts and the services now, as the first call of any method does. In this order: the
   * image config is read and validated; the queue name is read and validated; a Resizer with a
   * task queue builds its Dispatcher; the services are built. A part, config or queue name failure
   * rejects. A Dispatcher failure (a task queue without gatesByTask and no lock store,
   * RESIZE_LOCKS_REQUIRED, or an invalid coordination) does not: it is logged once, reads serve
   * stored previews and queue nothing, uploads and inline renders work, verify() rejects with it.
   * A queue name's invalid timing is met per call instead. The next call retries what failed.
   */
  async ready(): Promise<void> {
    this.#services();
  }

  /**
   * The services: built on the first call that succeeds, then the same object (a failed build
   * leaves nothing behind). The image config comes first: a broken config file, which a lazy
   * coordination reads too, fails as itself and is never logged as a queue failure. The Dispatcher
   * comes next, in its own step, so its failure leaves the others usable.
   */
  #services(): Services {
    const config = this.config;
    const { queueName } = this;
    this.#ensureDispatcher();
    if (!this.#builtServices) {
      const { storage, media } = this;
      const catalog = new Catalog(
        this.#profiles === undefined ? {} : this.#profiles,
        config,
        this.#pipelines,
        this.#engine,
      );
      if (
        typeof media.loadMedia !== 'function' ||
        typeof media.commit !== 'function' ||
        typeof media.invalidatePreviews !== 'function'
      ) {
        throw new ResizeSetupError(
          'resize: the media store requires loadMedia, commit and invalidatePreviews',
          { code: 'RESIZE_MEDIA_COMMIT_MISSING', retryable: false },
        );
      }
      const uploader = new Uploader({
        storage,
        decoders: this.#decoders,
        config,
        metrics: this.#boundMetrics,
      });
      const processor = new Processor({
        catalog,
        media,
        storage,
        decoders: this.#decoders,
        engine: this.#engine,
        pipelines: this.#pipelines,
        hooks: this.#hooks,
        config,
        logger: this.logger,
        name: this.name,
        metrics: this.#boundMetrics,
        cleanup: this.#cleanup(),
      });
      const operations = new ProfileOperations({
        catalog,
        processor,
        name: this.name,
        logger: this.logger,
        media,
        storage,
        metrics: this.#boundMetrics,
        queueName,
        dispatcher: () => {
          if (this.#queueFailure) {
            throw this.#queueFailure.error;
          }
          return this.#dispatcher;
        },
      });
      this.#builtServices = { catalog, uploader, processor, operations };
      this.onServicesBuilt();
    }
    return this.#builtServices;
  }

  /** Called once after the services have been built. */
  protected onServicesBuilt(): void {}

  /** Synchronous. Never loads a document, uses a queue or decodes bytes. */
  read(
    media: MediaInput,
    profiles: Name | readonly Name[],
  ): ProfileRead<Name>[] {
    // Once built, a read retries nothing: the calls that queue rebuild a failed Dispatcher.
    const { operations } = this.#builtServices ?? this.#services();
    return operations.read(media, profiles) as ProfileRead<Name>[];
  }

  /** The first ready URL in profile format order. */
  url(media: MediaInput, profile: Name): string | undefined {
    for (const entry of this.read(media, [profile])) {
      if (entry.status === 'ready') {
        return entry.url;
      }
    }
    return undefined;
  }

  /** Prefer the configured queue. Never fall back to rendering after a queue failure. */
  async ensure(
    mediaId: string,
    profiles: Name | readonly Name[],
    options?: EnsureOptions,
  ): Promise<PreviewReport<Name>> {
    const { operations } = this.#services();
    const results = await operations.ensure(
      mediaId,
      profiles,
      options === undefined
        ? { mode: this.tasks ? 'queue' : 'inline' }
        : options,
    );
    return previewReport(results as ProfileResult<Name>[]);
  }

  async readAndQueue(
    media: MediaInput,
    profiles: Name | readonly Name[],
    queue?: string,
  ): Promise<PreviewReport<Name> & { view: ProfileRead<Name>[] }> {
    const { operations } = this.#services();
    const { view, demand } = await operations.readAndQueue(
      media,
      profiles,
      queue,
      this.#dispatcher !== undefined,
    );
    return {
      view: view as ProfileRead<Name>[],
      ...previewReport(demand as ProfileResult<Name>[]),
    };
  }

  async drainCleanup(opts: { mediaId: string; now?: Date; limit?: number }) {
    return this.#services().processor.drainCleanup(opts);
  }

  async revoke(opts: { mediaId: string; pipeline?: string }) {
    return this.#services().processor.revoke(opts);
  }

  /**
   * Build the Dispatcher of a Resizer with a task queue, unless it exists. A failure is kept for
   * verify() and logged when it first happens or its message changes, never on every
   * call; a later call that succeeds (e.g. a lazy getTiming(queue) that is valid now) clears it.
   */
  #ensureDispatcher(): void {
    // A task queue or lock store that cannot be built throws: only the set-up below is recorded.
    const { tasks, locks } = this;
    if (this.#dispatcher || !tasks) {
      return;
    }
    try {
      this.#dispatcher = this.#buildDispatcher(tasks, locks);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.#queueFailure?.message !== message) {
        this.#queueFailure = { error, message };
        logNeverThrow(
          this.logger,
          `resize: Resizer '${this.name}' cannot use its task queue — reads serve stored previews only and queue nothing, verify() rejects`,
          error,
        );
      }
      return;
    }
    this.#queueFailure = undefined;
  }

  /**
   * The Dispatcher with the validated coordination. A task queue without gatesByTask needs the
   * lock store for its gate locks, so without one it is RESIZE_LOCKS_REQUIRED. No timing is read
   * here: a queue name's timing is checked by verify(), at worker start and on each call. The
   * coordination is read (a function is called) and validated; it is kept only when the Dispatcher
   * is built, so a failed set-up reads it again on the next call.
   */
  #buildDispatcher(tasks: TaskQueue, locks: LockStore | undefined): Dispatcher {
    if (!locks && !tasks.gatesByTask) {
      throw locksRequired(this.name);
    }
    const source = this.#coordinationSource;
    const coordination = fillCoordination(
      typeof source === 'function' ? source() : source,
    );
    this.#coordination = coordination;
    return new Dispatcher({
      tasks,
      locks,
      coordination,
      timingOf: (queue) => timingOf(tasks, queue),
      name: this.name,
      logger: this.logger,
    });
  }

  /** The validated image config; a lazy config (a function) is read and validated on first use. */
  get config(): ResizeConfig {
    this.#resolvedConfig ??= resolveImageConfig(this.#config());
    return this.#resolvedConfig;
  }

  /**
   * Whether this Resizer deletes the files its writes leave unreferenced: the option, else the
   * config's `cleanup`, else false.
   */
  #cleanup(): boolean {
    return this.#cleanupOption ?? this.config.cleanup ?? false;
  }

  /**
   * Optional startup check: build the drivers and resolve and validate the config (see ready());
   * check that the Resizer can set up its queued work (the coordination, and a lock store beside a
   * task queue without gatesByTask); run the optional verify() of the storage and of the media
   * store, and the lock store's verify(), then each decoder's optional verify(), then the
   * engine's optional verify() and its `formats` against the config; then check this Resizer's
   * queueName: its timing, the task queue's own verify(), and that it is served. Framework hosts
   * call it after `Server.init()` to fail at boot instead of at the first upload or read; it is the
   * one call that rejects for a task queue that cannot be used (the read path degrades instead).
   * The worker runs the same checks for the queue names it consumes. It also logs a warning when
   * `upload.maxBytes` is above `limits.sourceBytes`: the stricter limit wins, since a task could
   * never read a larger stored file, so the host's larger number silently does nothing. Once per
   * Resizer, it warns when `cleanup` is on and the storage has no `delete(ref)`.
   */
  async verify(): Promise<void> {
    await this.#verifyServices(undefined);
    const { upload, limits } = this.config;
    if (upload.maxBytes > limits.sourceBytes) {
      logNeverThrow(
        this.logger,
        `resize: upload.maxBytes (${upload.maxBytes}) is above limits.sourceBytes (${limits.sourceBytes}), so uploadOriginal() refuses a larger body with RESIZE_ORIGINAL_TOO_LARGE — raise limits.sourceBytes to accept it, or lower upload.maxBytes`,
        undefined,
        'warn',
      );
    }
    if (!this.#warnedNoDelete && this.#cleanup() && !hasDelete(this.storage)) {
      this.#warnedNoDelete = true;
      logNeverThrow(
        this.logger,
        'resize: the storage has no delete(ref), so the preview files that writes replace or leave unrecorded are not deleted — add delete() to the storage driver (only if every upload() returns a new ref), or set cleanup: false',
        undefined,
        'warn',
      );
    }
    if (this.tasks) {
      await this.#verifyQueue(this.queueName, undefined);
    }
  }

  /**
   * The checks of verify() that need no queue name: the parts, the config, the Resizer-wide queue
   * set-up, the storage, the media store, the lock store, the decoders and the engine. Reads no
   * timing. A storage or lock store already in `verified` is not checked again.
   */
  async #verifyServices(verified: Set<object> | undefined): Promise<void> {
    // ready() resolves while the task queue cannot be used; verify() rejects with the reason.
    const { catalog } = this.#services();
    if (this.#queueFailure) {
      throw this.#queueFailure.error;
    }
    await verifyPart(this.storage, verified);
    await this.media.verify?.();
    await verifyPart(this.locks, verified);
    await this.#decoders.verify();
    const { encode, limits } = this.config;
    await this.#engine.verify?.({
      formats: catalog.formats,
      encode,
      limits,
    });
  }

  /**
   * The checks of verify() for one queue name: its timing, the task queue's verify() and that it
   * serves the name. A task queue already in `verified` is not checked again.
   */
  async #verifyQueue(
    queue: string,
    verified: Set<object> | undefined,
  ): Promise<void> {
    this.#services();
    const { tasks } = this;
    if (!tasks) {
      return;
    }
    const timing = timingOf(tasks, queue);
    tasks.checkTiming?.(queue, timing);
    await verifyPart(tasks, verified);
    if (tasks.servesQueue && !tasks.servesQueue(queue)) {
      throw new ResizeSetupError(
        queue === this.queueName
          ? `resize: Resizer '${this.name}' queues to '${queue}' (its \`queueName\`), which its task queue does not serve`
          : `resize: Resizer '${this.name}' cannot use queue '${queue}', which its task queue does not serve`,
        { code: 'RESIZE_QUEUE_NOT_SERVED' },
      );
    }
  }

  /** True when `name` is registered. `default` always exists: unregistered, it has no steps. */
  hasPipeline(name: string): boolean {
    return this.#pipelines.has(name);
  }

  /**
   * Retire previews in one pipeline or the entire Resizer and return the removed refs.
   * A revisioned store increments the generation even if the scope was empty. With cleanup
   * enabled it records deferred deletions atomically. Use revoke for immediate deletion.
   */
  async invalidate(opts: InvalidateOpts): Promise<StorageRef[]> {
    return this.#services().processor.invalidate(opts);
  }

  /**
   * Only for a media whose document the host already deleted: delete the files `media` (the
   * document `findOneAndDelete()` returned, or a copy the host loaded before) names, this Resizer's
   * previews of every pipeline, each distinct ref once, and the original only with
   * `originals: 'delete'` (otherwise a preview row that names the original's ref is kept, and so is
   * one that cannot be compared with it, named in one warning). It ignores `cleanup`. One
   * loadMedia must find the document gone: a document still there is RESIZE_MEDIA_STILL_EXISTS, a
   * load that rejects rejects, and either way nothing is deleted. A storage without `delete(ref)`
   * is RESIZE_STORAGE_DELETE_MISSING, before any load. A delete that rejects is returned in
   * `failed`, never thrown. With `cleanup` on, a task still running for the media finds it gone and
   * deletes its own uploads.
   */
  async deleteMedia(opts: {
    media: MediaInput;
    originals?: 'retain' | 'delete';
  }): Promise<{
    deleted: StorageRef[];
    failed: { ref: StorageRef; error: unknown }[];
  }> {
    this.#services();
    const storage = this.storage;
    if (!hasDelete(storage)) {
      throw new ResizeSetupError(
        'resize: deleteMedia() needs a storage with delete(ref) — add delete() to the storage driver, or delete the files yourself',
        { code: 'RESIZE_STORAGE_DELETE_MISSING', retryable: false },
      );
    }
    // MediaInput as MediaLike: every reader treats null as absent.
    const media = opts.media as MediaLike;
    const mediaId = requireMediaId(media);
    if (await this.media.loadMedia(mediaId)) {
      throw new ResizeMediaError(
        `resize: deleteMedia() found media ${mediaId} still in the media store, so nothing was deleted — delete the document first, then call deleteMedia() with the copy you loaded before; for a media that stays, use invalidate()`,
        { code: 'RESIZE_MEDIA_STILL_EXISTS', mediaId },
      );
    }
    // A lean copy can hold `previews: null`, a `null` row or `original: null`.
    const original = media.original?.storageRef;
    const retainOriginal = opts.originals !== 'delete' && original != null;
    const originalKey = original != null ? refKey(original) : undefined;
    const refs: StorageRef[] = [];
    const doubtful: StorageRef[] = [];
    const doubtfulKeys = new Set<string>();
    const cleanup = media.resizeCleanup ?? [];
    if (
      !Array.isArray(cleanup) ||
      cleanup.some(
        (entry) =>
          entry?.ref == null ||
          typeof entry.resizer !== 'string' ||
          !entry.resizer,
      )
    ) {
      throw new ResizeMediaError(
        `resize: invalid resizeCleanup for media ${mediaId}. Repair the deletion snapshot before retrying.`,
        { code: 'RESIZE_MEDIA_CLEANUP_INVALID', mediaId, retryable: false },
      );
    }
    const deferred = cleanup.map((entry) => ({
      storageRef: entry.ref,
      resizer: entry.resizer,
    }));
    for (const row of [...(media.previews ?? []), ...deferred]) {
      const ref = row?.storageRef;
      if (ref == null || previewScope(row).resizer !== this.name) {
        continue;
      }
      // A retained original is never deleted through a row that names it: a ref equal to it by
      // `refKey` is kept, and so is any ref when either cannot be encoded (kept on doubt).
      if (retainOriginal) {
        const key = refKey(ref);
        if (key === undefined || originalKey === undefined) {
          // Each file once: rows can share a ref (one that cannot be encoded counts as its own).
          if (key === undefined) {
            doubtful.push(ref);
          } else if (!doubtfulKeys.has(key)) {
            doubtfulKeys.add(key);
            doubtful.push(ref);
          }
          continue;
        }
        if (key === originalKey) {
          continue;
        }
      }
      refs.push(ref);
    }
    if (doubtful.length > 0) {
      logNeverThrow(
        this.logger,
        `resize deleteMedia: ${doubtful.length} preview file(s) of media ${mediaId} are kept because their storage ref or the original's cannot be read, so they may be the original: storage refs ${doubtful.map((ref) => describeRef({ storageRef: ref })).join(', ')}`,
        undefined,
        'warn',
      );
    }
    if (opts.originals === 'delete' && original != null) {
      refs.push(original);
    }
    return deleteRefs(storage, refs);
  }

  /** Store an untouched, byte-sniffed original. Does not create media or queue work. */
  async uploadOriginal(opts: UploadOriginalOpts): Promise<Required<Original>> {
    return this.#services().uploader.upload(opts);
  }

  /**
   * Measure and decode an object already in storage, and return the `Original` that
   * `uploadOriginal` would return for it. It stores nothing, writes nothing and queues nothing. Save
   * the result as it is: its `storageRef`, the JSON form of the one given, is signed into every
   * preview's origin, so a changed ref regenerates that media's previews. On a request path pass
   * `maxBytes`, which lowers `limits.sourceBytes` for this call.
   */
  async adoptOriginal(opts: AdoptOriginalOpts): Promise<Required<Original>> {
    return this.#services().uploader.adopt(opts);
  }
}

/** The Resizer registered under `name`, default 'default' (worker entry, host code, late taps). */
export function getResizer(name?: string): Resizer {
  return registry.get(name);
}

/** Every registered Resizer, in construction order (the worker serves all of them). */
export function listResizers(): Resizer[] {
  return registry.list();
}

/**
 * The part shared in this process under `key` (the framework adapter's task queue): built once by
 * `build`, forgotten with the Resizers by resetResizerForTests(). A build that throws is built
 * again on the next call. Internal: the main entry does not export it, and it may change in any
 * release.
 * @internal
 */
export function sharedPart<V>(key: string, build: () => V): V {
  return registry.shared(key, build);
}

/**
 * TEST-ONLY: forget every constructed Resizer and shared part so a test can construct fresh ones.
 * The framework adapter's task queue is such a shared part, kept per process: a test that installs
 * another fake app without calling this keeps the task queue built for the previous app.
 */
export function resetResizerForTests(): void {
  registry.reset();
}
