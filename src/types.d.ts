// Hand-authored public types for @adaptivestone/framework-module-resize.
// This file is copied verbatim into dist by postBuild.ts (tsc does not emit it),
// so it MUST stay dependency-free: no imports of source (.ts) modules and no
// runtime imports. Source-coupled types live in src/contracts/: the driver contracts
// (ResizeStorage, MediaStore, LockStore, TaskQueue) and the pipeline and hook types that
// reference them or sharp (Pipeline, BeforeStep, VariantStep, HookName, HookSignatures,
// HookTaps). ResizerOptions stays beside the Resizer in resizer.ts.

// Recursive partial for environment-specific config overrides. Arrays stay whole because
// the framework replaces them while merging resize.ts with resize.<NODE_ENV>.ts. Objects are
// partial at every depth, `encode.formats` entries too, although the module's merge replaces
// `encode.formats` whole: an override that sets it must hold every format it generates.
export type DeepPartial<T> = T extends readonly (infer _U)[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

// ---------------------------------------------------------------------------
// Logging and events a Resizer is given (the framework adapter passes the app's own).
// ---------------------------------------------------------------------------

export interface ResizeLogger {
  info(msg: string, ...rest: unknown[]): void;
  warn(msg: string, ...rest: unknown[]): void;
  error(msg: string, ...rest: unknown[]): void;
  // Optional: LogMetrics writes its per-call lines here when asked to (`debug: true`), as
  // `debug(msg: string)`. Any value is accepted, as before this member was declared: LogMetrics
  // calls it only when it is a function, and otherwise drops those lines.
  debug?: unknown;
}

export interface ResizeEventBus {
  emit(name: string, ...args: unknown[]): void;
}

// ---------------------------------------------------------------------------
// Data shapes
// ---------------------------------------------------------------------------

// Format ids are deliberately open strings. A host using a custom libvips build or its own engine
// can enable additional input/output formats in config without changing this package.
export type PreviewFormat = string;
export type OriginalFormat = string;

// A JSON-compatible locator owned and validated by the active storage driver.
export type StorageRef = unknown;

export interface Original {
  /** New opaque revision for every upload/adoption or in-place replacement. */
  sourceRevision?: string;
  storageRef: StorageRef;
  format?: string;
  size?: number;
  contentType?: string;
  width?: number; // captured at upload or adoption; backfilled by the worker if missing
  height?: number;
}

export interface UploadOriginalOpts {
  body: Buffer | Uint8Array;
  /** Originals are private unless explicitly made public. */
  visibility?: 'public' | 'private';
  namespace?: string;
  // What this call accepts, within upload.*: it narrows and never widens. A key left out, or null,
  // narrows nothing. Malformed (an unknown key or an object that is not plain included), or a format
  // upload.formats does not list: RESIZE_UPLOAD_ACCEPT_INVALID, before the bytes are read.
  accept?: {
    formats?: OriginalFormat[] | null; // a non-empty list; each id in upload.formats
    maxBytes?: number | null; // a positive safe integer; above upload.maxBytes it changes nothing
    minWidth?: number | null; // a positive safe integer: the upright width the returned Original records
    minHeight?: number | null; // the same, for the height; an SVG's measured size counts too
  } | null;
}

export interface AdoptOriginalOpts {
  // The driver's locator of an object already in storage, built from the host's own records. The
  // result holds its JSON form, which is what gets saved and what every preview's origin signs. A ref
  // JSON cannot represent is RESIZE_ORIGINAL_STORAGE_REF_INVALID.
  storageRef: StorageRef;
  // The most this call reads, in bytes: a positive safe integer, for an adoption on a request path.
  // It lowers limits.sourceBytes for this call and cannot raise it. Over it: RESIZE_ORIGINAL_TOO_LARGE.
  maxBytes?: number;
}

// Which Resizer and pipeline rendered a preview. Part of the preview identity, so different
// renderings of the same media at the same size never share a stored preview.
export interface PreviewScope {
  resizer: string; // Resizer name
  pipeline: string; // pipeline name
}

export interface Preview {
  sourceRevision?: string;
  /** Resizer-wide and pipeline invalidation generations captured before rendering. */
  generation?: string;
  /** Profile revision excluding encoder quality. Used to decide whether a stale URL can be served. */
  profileStamp?: string;
  storageRef: StorageRef;
  // The full preview identity: resizer:pipeline:@profile:format.
  identity?: string;
  resizer?: string; // Resizer that generated it; absent → 'default'
  pipeline?: string; // pipeline that generated it; absent → 'default'
  // Compiled profile key, always @profile on newly rendered output.
  sizeKey: string;
  actualWidth?: number;
  actualHeight?: number;
  format: PreviewFormat;
  contentType: string;
  /** The encoded preview's size in bytes. */
  bytes?: number;
  /** When the preview was stored. */
  createdAt?: Date;
  /** A signature of the original it was made from (its storage ref and dimensions). */
  origin?: string;
  /** A signature of its format's encode settings and the pipeline version. */
  encodeSig?: string;
}

export interface MediaLike {
  id?: string; // media id precedence: `media.id ?? String(media._id)`
  _id?: { toString(): string };
  original?: Original;
  previews?: Preview[];
  resizeGenerations?: Record<string, number>;
  resizeCleanup?: DeferredDelete[];
}

export interface DeferredDelete {
  id: string;
  resizer: string;
  pipeline?: string;
  ref: StorageRef;
  notBefore: Date;
}

// Read-only snapshot, including nullable Mixed fields from hydrated or lean documents.
export interface MediaInput {
  /** Database Mixed fields are inspected at runtime. */
  resizeGenerations?: unknown;
  resizeCleanup?: unknown;
  id?: string | null;
  _id?: { toString(): string } | null;
  original?: { [K in keyof Original]?: Original[K] | null } | null;
  previews?: readonly { [K in keyof Preview]?: Preview[K] | null }[] | null;
}

/** cover crops to a rectangle. inside preserves the whole image within one or both bounds. */
export type ProfileGeometry = { upscale?: boolean } & (
  | { mode: 'cover'; width: number; height: number }
  | { mode: 'inside'; width: number; height?: number }
  | { mode: 'inside'; width?: number; height: number }
);

export type ResizeProfile = ProfileGeometry & {
  /** Ordered by preference for url(). Defaults to WebP. */
  formats?: readonly PreviewFormat[];
  pipeline?: string;
  stale?: 'never' | 'same-source-and-pipeline';
};

export type ProfileCatalog = Readonly<Record<string, ResizeProfile>>;

export type ProfileRead<Name extends string = string> = {
  profile: Name;
  format: string;
} & (
  | {
      status: 'ready' | 'stale';
      url: string;
      contentType: string;
      width?: number;
      height?: number;
    }
  | { status: 'missing' }
  | { status: 'unavailable'; reason: 'no-original' | 'url' | 'projection' }
);

export type EnsureOptions =
  { mode: 'inline' } | { mode: 'queue'; queue?: string };

export type ProfileResult<Name extends string = string> = {
  profile: Name;
  format: string;
} & (
  | { status: 'alreadyReady' | 'created'; preview: Preview }
  | { status: 'accepted'; taskId: string }
  | {
      status: 'unconfirmed' | 'superseded' | 'failed';
      reason: string;
      retryable: boolean;
    }
);

/** An accepted queue task is successful, but its preview may not exist yet. */
export interface PreviewReport<Name extends string = string> {
  ok: boolean;
  ready: boolean;
  issues: Extract<ProfileResult<Name>, { reason: string }>[];
  results: ProfileResult<Name>[];
}

/** Only profile data is exposed to a pixel step. Storage and queue keys stay internal. */
export interface ProfileVariant {
  readonly profile: string;
  readonly format: PreviewFormat;
  readonly geometry: Readonly<ProfileGeometry>;
}

/** A task names a compiled profile. The worker supplies geometry from its catalog. */
export interface MissingPreview {
  profile: string;
  sizeKey: string;
  format: PreviewFormat;
  recipe: string;
  sourceRevision: string;
  generation: string;
}

export interface EnqueueReceipt {
  taskId: string;
  previews: MissingPreview[];
}

// Public URLs keyed by profile name, then format.
export interface PictureUrls {
  mediaType?: string;
  id?: string;
  sizes: {
    [sizeKey: string]:
      | {
          [format: string]:
            | {
                url: string;
                contentType?: string;
                width?: number; // the preview's real size, when its row records it
                height?: number;
              }
            | undefined;
        }
      | undefined;
  };
}

// ---------------------------------------------------------------------------
// Options of the Resizer's methods, named so hosts can annotate their call sites
// ---------------------------------------------------------------------------

/**
 * A part given as a function: called once, on first use, sync or async. It lets a Resizer be
 * constructed at import time and build a driver later, e.g. from config that is not loaded yet or
 * from an optional peer imported only when selected.
 */
export type LazyPart<T> = () => T | Promise<T>;

// Options for `invalidate`: which of this Resizer's stored previews of a media to remove.
export interface InvalidateOpts {
  mediaId: string;
  pipeline?: string; // only its rows; default: every pipeline of this Resizer
}

// ---------------------------------------------------------------------------
// Config (the framework returns the fully resolved value from app.getConfig('resize'))
//
// MODULE behavior only. Storage-specific options (buckets, base URL, signed-URL
// settings) live in the storage driver; queue-specific options (SQS queue URL, region) live in
// the task queue — both are passed to the Resizer constructor. The core config never knows what a
// "bucket" or "queue URL" is, so a new storage driver or task queue is self-contained and the
// module never changes.
// ---------------------------------------------------------------------------

// How strict decoding is: Sharp's `failOn`, from least to most strict.
export type ResizeFailOn = 'none' | 'truncated' | 'error' | 'warning';

// Decode/decompression-bomb guards (`ResizeConfig.limits`). Every decoder receives them.
export interface ResizeLimits {
  inputPixels: number; // default 268402689 — sharp limitInputPixels (decoder bomb guard)
  sourcePixels: number; // default 50_000_000 per source frame, also bounds the decoded stack
  sourceBytes: number; // default 268_435_456 — largest original a worker or adoptOriginal() reads into memory
  resultDimension: number; // default 5000 — cap on each output dimension
  animationFrames: number; // default 64 — cap decoded frames (animation-bomb guard)
  previewMemoryBytes?: number; // no default — a preview predicted to hold more raw pixels than this is refused with RESIZE_SOURCE_TOO_LARGE, before the decode unless beforeSteps decide its size; not signed
  processingTimeoutSeconds: number; // default 30, at most 3600 — timeout per decode, resize and encode operation, also on a variantStep's rasterToSharp chain from a raster the module handed over or made from one through sharpToRaster (one read back from a .clone() has none)
  failOn: ResizeFailOn; // default 'error' — a source refused at this level is RESIZE_SOURCE_DAMAGED; not signed
}

export interface ResizeConfig {
  upload: {
    maxBytes: number;
    formats: OriginalFormat[];
    verify: 'none' | 'decode'; // default 'none' — 'decode' also decodes a raster original once before storing it
  };
  animated: boolean; // default false — true keeps GIF/WebP frames

  // Options are passed to the engine's encode (SharpEngine: toFormat). Keys are format ids, so hosts
  // with additional codecs can configure them without a module code change.
  encode: {
    formats: Record<string, Record<string, unknown>>;
    sharpen: Record<ProfileGeometry['mode'], boolean> | false;
    flatten: { formats: string[]; background: string };
  };

  // Decode/decompression-bomb guards.
  limits: ResizeLimits;

  // Variants processed in parallel per queued task or inline call. Default 4; keep
  // concurrency × the worker's Sharp concurrency ≈ CPU cores.
  concurrency: number;

  cleanup?: boolean; // default true; see README Deleting files
  /** Old URLs remain readable for this long; stores persist deferred deletes. Default 24 hours. */
  cleanupRetentionMs?: number;
}

/** Image settings supplied in code or a config file; missing nested keys take package defaults. */
export type ResizeConfigInput = DeepPartial<ResizeConfig>;

// Queue timing: a task queue's timing (MongoTaskQueue / SqsTaskQueue `timing`; in a framework host,
// each entry of `queues` in src/config/resize.ts sets its own queue's). How long locks last is not
// timing: that is the Resizer's `coordination` (CoordinationOptions).
export interface QueueTimingOptions {
  leaseMs: number; // default 60000, at most 2147483647 — the heartbeat renews at leaseMs / 2
  retryBackoffMs: { base: number; max: number }; // default { base: 5000, max: 300000 }
  maxAttempts: number; // default 5 — deliveries before dead-letter (every lease counts, incl. reclaims)
  idlePollMs: number; // default 1000, at most 2147483647 — sleep after an empty poll
  taskTimeoutMs: number; // default 600000, at most 2147483647 — a task running longer is failed (given back when a worker stop came first)
  operationTimeoutMs?: number; // default 30000 — maximum wait for one worker queue operation
  enqueueTimeoutMs?: number; // default 250 — total enqueue I/O budget on a read or ensure
}

// How a Resizer with a task queue coordinates its queued work, in ms
// (`new Resizer({ coordination })`, or `coordination` in a framework host's src/config/resize.ts). Missing
// values take the defaults (defaultCoordination); only the core validates them, when the Resizer
// sets up its task queue. An inline-only Resizer never reads them.
export interface CoordinationOptions {
  // default 600000 — how long the gate lock of a queued task holds its media, pipeline and queue
  // until a worker starts the task and extends it per lease (on a task queue without its own gate,
  // e.g. SQS); a task given back is held for it again. Raise it when tasks wait longer.
  gateTtlMs?: number;
  // default 600000 — after a task is dead-lettered, no new task for that media, pipeline and
  // queue is queued for this long.
  cooldownMs?: number;
}

// The framework worker command's settings (`worker` in src/config/resize.ts).
export interface FrameworkWorkerConfig {
  enabled: boolean; // default false — permits `npm run cli ResizeWorker` to run
  sharpConcurrency: number; // default 1 — sharp.concurrency()
  sharpCache: boolean; // default false — sharp.cache()
  // No default (no deadline); 0 to 2147483647 — bounds a stop: this many ms after SIGTERM/SIGINT, a
  // task still running is detached and no queue or lock call is waited for, so 0 detaches a running
  // task at once. See README "Stopping a worker".
  stopGraceMs?: number;
}

// Where a Resizer keeps files: the config's `storage` section (createResizer's config, or a
// framework host's config file). Credentials are not config: the AWS SDK reads them from its
// default provider chain.
export interface LocalStorageConfig {
  driver: 'local'; // LocalFsStorage
  rootDir: string; // public previews; non-empty; serve exactly this directory, never a parent
  publicBaseUrl: string; // URL prefix, e.g. '/media'
  privateRootDir?: string; // private originals; non-empty; default rootDir + '-private'
}
export interface S3StorageConfig {
  driver: 's3'; // S3Storage (needs @aws-sdk/client-s3; signedUrl also needs @aws-sdk/s3-request-presigner)
  bucketPublic: string; // previews
  bucketPrivate?: string; // originals; must differ from bucketPublic
  publicBaseUrl?: string; // CDN/base URL
  region?: string;
  endpoint?: string; // S3-compatible: MinIO / localstack / R2
  forcePathStyle?: boolean;
  cacheControl?: string | false; // Cache-Control of public objects; default 'public, max-age=31536000, immutable'; false: no header (not no-store)
}
export type StorageConfig = LocalStorageConfig | S3StorageConfig;

// The database a Resizer's media store (and its gate locks and database queue) lives in: the
// config's `database` section.
export interface MongoDatabaseConfig {
  driver: 'mongo'; // MongoDatabase (…/drivers/mongo.js)
  connection: unknown; // a Mongoose connection; the driver checks it
  mediaModel: unknown; // the host's media model on that connection; the driver checks it
}

/**
 * One named queue: where its tasks wait, and that queue's timing (any QueueTimingOptions key; the
 * rest default). A framework host defines each queue once, in `queues` of src/config/resize.ts.
 */
export type QueueConfig = DatabaseQueueConfig | SqsQueueConfig;
/** A queue whose tasks wait in the app's ResizeTask model, with that queue's timing. */
export interface DatabaseQueueConfig extends Partial<QueueTimingOptions> {
  /** The app's queue over its ResizeTask model. */
  driver: 'database';
}
/** A queue whose tasks wait in its own SQS queue, with that queue's timing. */
export interface SqsQueueConfig extends Partial<QueueTimingOptions> {
  /** SqsTaskQueue (needs @aws-sdk/client-sqs). */
  driver: 'sqs';
  /** This queue's own SQS queue. */
  queueUrl: string;
  deadLetterQueueUrl?: string;
  /** Long poll per claim; default 10. */
  waitTimeSeconds?: number;
  region?: string;
  endpoint?: string;
}

// ---------------------------------------------------------------------------
// The sections a registered custom driver adds. The driver registry (DriverRegistry, beside the
// driver contracts) fits this structural shape, so the helpers below need no import. Each reads the
// section type off a registered driver's `fromConfig` parameter (for a queue driver, off its
// entries' `section`) and adds `{ driver: <the name it is registered under> }`.
// ---------------------------------------------------------------------------

/** A driver registry as the section helpers read it (internal to this file). */
interface DriverRegistryShape {
  storage?: Record<string, { fromConfig(section: never, ctx: never): unknown }>;
  database?: Record<
    string,
    { fromConfig(section: never, ctx: never): unknown }
  >;
  queue?: Record<string, { fromConfig(entries: never, ctx: never): unknown }>;
}

/** The `storage` sections of the storage drivers registered in `D`. */
export type StorageSectionOf<D extends DriverRegistryShape> = {
  [K in keyof NonNullable<D['storage']> & string]: (NonNullable<
    D['storage']
  >[K] extends { fromConfig(section: infer S, ctx: never): unknown }
    ? S
    : never) & { driver: K };
}[keyof NonNullable<D['storage']> & string];

/** The `database` sections of the database drivers registered in `D`. */
export type DatabaseSectionOf<D extends DriverRegistryShape> = {
  [K in keyof NonNullable<D['database']> & string]: (NonNullable<
    D['database']
  >[K] extends { fromConfig(section: infer S, ctx: never): unknown }
    ? S
    : never) & { driver: K };
}[keyof NonNullable<D['database']> & string];

/** The `queues` entries of the queue drivers registered in `D`. */
export type QueueSectionOf<D extends DriverRegistryShape> = {
  [K in keyof NonNullable<D['queue']> & string]: (NonNullable<
    D['queue']
  >[K] extends {
    fromConfig(entries: readonly { section: infer S }[], ctx: never): unknown;
  }
    ? S
    : never) &
    Partial<QueueTimingOptions> & { driver: K };
}[keyof NonNullable<D['queue']> & string];

/**
 * The sections of a Resizer's config beside its image settings (createResizer's config). `D` is the
 * registry of the host's own drivers: each adds its sections to the built-in ones.
 */
// biome-ignore lint/complexity/noBannedTypes: `{}` is the empty registry, the default when a host registers no driver
export interface ResizerSections<D extends DriverRegistryShape = {}> {
  storage?: StorageConfig | StorageSectionOf<D>;
  database?: MongoDatabaseConfig | DatabaseSectionOf<D>;
  /**
   * The queue name of this Resizer's tasks (a key of `queues`), or false for inline only. Missing:
   * 'default' when `queues` has entries, else inline only.
   */
  queue?: string | false;
  /** Every queue, by name. */
  queues?: Record<string, QueueConfig | QueueSectionOf<D>>;
  coordination?: CoordinationOptions;
}

// A config file a framework host writes: `src/config/resize.ts`, or another Resizer's file
// (`configName`). The image settings, `mediaModelName`, `storage` and `queue` belong to that
// Resizer. `queues`, `worker` and `coordination` are process-wide: the adapter reads them only from
// src/config/resize.ts and rejects them in any other file. resize.<NODE_ENV>.ts overrides any of
// them per environment. `D` is the registry of the host's own drivers (the `drivers` option): each
// adds its `storage` and `queues` sections.
// biome-ignore lint/complexity/noBannedTypes: `{}` is the empty registry, the default when a host registers no driver
export interface FrameworkResizeConfig<D extends DriverRegistryShape = {}>
  extends ResizeConfigInput {
  mediaModelName: string; // host media model, e.g. 'File' or 'Media'
  storage?: StorageConfig | StorageSectionOf<D>; // required unless the code passes `storage`
  /**
   * The queue name of this Resizer's tasks (a key of `queues`), or false for inline only. Missing:
   * 'default' when `queues` has entries, else inline only.
   */
  queue?: string | false;
  /** Process-wide: every queue, by name. */
  queues?: Record<string, QueueConfig | QueueSectionOf<D>>;
  /** Process-wide; a missing key takes defaultWorkerOptions. */
  worker?: Partial<FrameworkWorkerConfig>;
  /** Process-wide; default: defaultCoordination. */
  coordination?: CoordinationOptions;
}

/**
 * A file that overrides part of a config, e.g. resize.<NODE_ENV>.ts: every object key by key, at any
 * depth; arrays stay whole, as the framework's merge replaces them. The type leaves the entries
 * of `encode.formats` partial too, but at run time the module replaces `encode.formats` whole: an
 * override that sets it must hold every format it generates.
 */
// biome-ignore lint/complexity/noBannedTypes: `{}` is the empty registry, the default when a host registers no driver
export type PartialFrameworkResizeConfig<D extends DriverRegistryShape = {}> =
  DeepPartial<FrameworkResizeConfig<D>>;

// biome-ignore lint/complexity/noUselessEmptyExport: in a declaration file every top-level declaration is exported unless the file has an empty export; this one keeps DriverRegistryShape (not marked `export`) private
export {};
