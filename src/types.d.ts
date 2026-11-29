// Hand-authored public types for @adaptivestone/framework-module-resize.
// This file is copied verbatim into dist by postBuild.ts (tsc does not emit it),
// so it MUST stay dependency-free: no imports of source (.ts) modules and no
// runtime imports. Source-coupled types live in src/contracts/: the driver contracts
// (ResizeStorage, MediaStore, LockStore, TaskQueue) and the pipeline and hook types that
// reference them or sharp (Pipeline, BeforeStep, VariantStep, HookName, HookSignatures,
// HookTaps, HookFn). ResizerOptions stays beside the Resizer in resizer.ts.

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

// Canonical filter bag. Host-defined semantics; the module only canonicalizes it
// into the identity. e.g. { blur: 40 }. Empty / undefined → 'none' in the identity.
export type Filters = Record<string, string | number | boolean>;

// A JSON-compatible locator owned and validated by the active storage driver.
export type StorageRef = unknown;

export interface Original {
  storageRef: StorageRef;
  format?: string;
  size?: number;
  contentType?: string;
  width?: number; // captured at upload or adoption; backfilled by the worker if missing
  height?: number;
}

export interface UploadOriginalOpts {
  body: Buffer | Uint8Array;
  visibility: 'public' | 'private';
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
  storageRef: StorageRef;
  // The full preview identity (resizer:pipeline:sizeKey:format:filters). The media store keeps one
  // row per identity; absent on rows written before previews carried it.
  identity?: string;
  resizer?: string; // Resizer that generated it; absent → 'default'
  pipeline?: string; // pipeline that generated it; absent → 'default'
  // canonical size key; part of the preview identity (resizer:pipeline:sizeKey:format:filterSig)
  sizeKey: string;
  filters?: Filters; // part of the preview identity, as its filter signature
  requestedWidth?: number;
  requestedHeight?: number;
  actualWidth?: number;
  actualHeight?: number;
  format: PreviewFormat;
  contentType: string;
  fit?: boolean; // true = uncropped "full"/contain variant (the `fit` token)
  // Recorded on every row from this release on; absent on rows written before.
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
}

/**
 * A media as a database hands it back: a hydrated or lean Mongoose document of a schema that spreads
 * resizeMediaSchemaFragment passes as it is. Any field may be absent or null, and `filters` is what a
 * Mixed path reads as. resolve, prewarm, generate, invalidate, deleteMedia and isCatalogCovered take
 * it; a MediaLike is one. A null `previews` reads as no rows, but store `[]` or leave the field out,
 * never null: MongoMediaStore appends with `$push`, which MongoDB refuses on null.
 * generate() and invalidate() update the object passed, `readonly` notwithstanding: generate() may
 * replace its `previews` and set the original's width and height, and invalidate() splices the rows
 * it removed out of `previews`.
 */
export interface MediaInput {
  id?: string | null;
  _id?: { toString(): string } | null;
  original?: { [K in keyof Original]?: Original[K] | null } | null;
  previews?:
    | readonly ({
        [K in Exclude<keyof Preview, 'filters'>]?: Preview[K] | null;
      } & {
        filters?: unknown;
      })[]
    | null;
}

// fit:true → the uncropped variant bounded by config.maxSize (size key "fit").
// width/height present → a cropped (cover) variant. filters → keyed alternate rendering.
export interface SizeInput {
  width?: number;
  height?: number;
  fit?: boolean;
  filters?: Filters;
}

export interface MissingPreview {
  sizeKey: string;
  filters?: Filters;
  requestedWidth?: number;
  requestedHeight?: number;
  format: PreviewFormat;
  fit?: boolean;
}

export interface ReadyEntry {
  sizeKey: string;
  format: PreviewFormat;
  filters?: Filters;
  url: string;
  preview: Preview; // the stored preview this entry serves
  contentType: string; // preview.contentType
  /**
   * Set only when the stored preview is stale: made from another original, or with other image
   * settings or pipeline version, or it cannot be proven fresh (written before previews recorded
   * their signatures, or its media has no stored dimensions or no original). It is still served,
   * unless its pipeline sets `serveStale: false`, and its replacement is requested like a missing
   * variant (see `ReadDecision.stale`).
   */
  stale?: true;
}

export interface ReadDecision {
  ready: ReadyEntry[];
  missing: MissingPreview[];
  /**
   * The variants that replace a stale stored preview (after `beforeEnqueue`), apart from
   * `missing`. Like `missing`, they are requested, and queued only when the read queues (not
   * with `enqueueMissing: false`, without an original, or without a usable task queue), so it does
   * not confirm a queued task; nor that the stale preview was served (a cell whose `publicUrl`
   * threw is not). Set only when there is one, so a fresh decision has no `stale` key. A pipeline
   * with `serveStale: false` lists its stale cells in `missing`, never here.
   */
  stale?: MissingPreview[];
}

export type PrewarmStatus =
  | 'ready'
  | 'accepted'
  | 'not-required'
  | 'incomplete';

export interface EnqueueReceipt {
  taskId: string;
  previews: MissingPreview[];
}

export interface EnqueueIssue {
  code:
    | 'RESIZE_ENQUEUE_NO_ORIGINAL'
    | 'RESIZE_ENQUEUE_NO_QUEUE'
    | 'RESIZE_ENQUEUE_LOCK_CONTENDED'
    | 'RESIZE_ENQUEUE_LOCK_FAILED'
    | 'RESIZE_ENQUEUE_QUEUE_FAILED'
    | 'RESIZE_ENQUEUE_UNCONFIRMED'
    | 'RESIZE_ENQUEUE_CONFIRM_FAILED'
    | 'RESIZE_ENQUEUE_VARIANT_CONFLICT'
    | 'RESIZE_TASK_IN_FLIGHT' // a task of this media, pipeline and queue is active or cooling down
    | 'RESIZE_PIPELINE_UNKNOWN' // the pipeline is not registered on this Resizer
    | 'RESIZE_FORMAT_NOT_CONFIGURED' // a requested format has no encode.formats entry
    | 'RESIZE_QUEUE_NOT_SERVED' // the task queue does not serve the call's queue name
    | 'RESIZE_ENQUEUE_INTERNAL_ERROR'; // prewarm caught an unexpected error (see message)
  // The code of the error behind the issue when that code is not one of the above, e.g.
  // RESIZE_PEER_MISSING or a custom driver's code behind RESIZE_ENQUEUE_QUEUE_FAILED,
  // RESIZE_LOCKS_REQUIRED behind RESIZE_ENQUEUE_LOCK_FAILED, or what a task queue names behind
  // RESIZE_ENQUEUE_UNCONFIRMED (RESIZE_MONGO_MODEL_OUTDATED).
  causeCode?: string;
  message: string;
  retryable: boolean;
  previews: MissingPreview[];
}

// What prewarm() reports for every requested variant. ready / accepted / notRequired / unconfirmed
// split the requested catalog; `tasks` holds the task-queue receipts; `issues` say why a variant is
// unconfirmed and whether a retry can help.
export interface PrewarmResult {
  status: PrewarmStatus;
  reason?: 'empty-request' | 'filtered';
  requested: MissingPreview[];
  ready: MissingPreview[];
  accepted: MissingPreview[];
  notRequired: MissingPreview[];
  unconfirmed: MissingPreview[];
  tasks: EnqueueReceipt[];
  issues: EnqueueIssue[];
}

// Generic `<picture>` map produced by `formatPictureUrls` (0.2). A convenience — not
// "the" host contract. `sizeKey` is whatever identity already is (`720x720`, `620w`, `fit`).
export interface PictureUrls {
  mediaType?: string;
  id?: string;
  sizes: {
    [sizeKey: string]: {
      [format: string]: {
        url: string;
        contentType?: string;
        width?: number; // the preview's real size, when its row records it
        height?: number;
      };
    };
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

export interface ResolveOpts {
  media: MediaInput;
  sizes: SizeInput[];
  pipeline?: string; // selects a registered pipeline; default 'default'
  formats?: PreviewFormat[]; // default = config.formats
  ctx?: Record<string, unknown>; // threaded to the read-path hooks
  enqueueMissing?: boolean; // default true when a task queue is set, false otherwise
  queue?: string; // queue for missing variants; default resizer.queueName
}

export interface PrewarmOpts {
  media: MediaInput;
  sizes: SizeInput[];
  pipeline?: string; // selects a registered pipeline; default 'default'
  formats?: PreviewFormat[]; // default = config.formats
  ctx?: Record<string, unknown>; // reaches the read-path waterfalls only (worker ctx stays {})
  queue?: string; // queue for missing variants; default resizer.queueName
}

// Options for eager `generate`.
export interface GenerateOpts {
  media: MediaInput;
  sizes: SizeInput[];
  pipeline?: string; // selects a registered pipeline; default 'default'
  formats?: PreviewFormat[]; // default = config.formats
  ctx?: Record<string, unknown>; // real ctx reaches pipeline steps (eager mode)
  persist?: boolean; // default true → $push previews + backfill dims
}

// `created` is only the rows THIS call produced. Empty + `failed === 0` is success
// (already stored and fresh, or an empty catalog). A stored preview made with other settings or
// from another original is outdated: it is rendered again and replaced. Total failure throws.
export interface GenerateResult {
  created: Preview[];
  failed: number;
  // The storage refs of the stored rows the write that stored `created` removed (one write): the
  // outdated rows, or a row of the same identity another worker stored meanwhile. Set only when
  // there are any, so never with `persist: false`. A ref a new row of that write or the original
  // holds is left out, because that file is in use. With cleanup on and a storage with delete(),
  // the module deleted those files, except those in `undeleted` or kept on doubt.
  replaced?: StorageRef[];
  // The refs the cleanup could not delete (each logged); set only when there are any. See README
  // Deleting files.
  undeleted?: StorageRef[];
}

// Options for `invalidate`: which of this Resizer's stored previews of a media to remove.
export interface InvalidateOpts {
  media: MediaInput;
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
  sourcePixels: number; // default 50_000_000 — rejected BEFORE decode (width*height*frames)
  sourceBytes: number; // default 268_435_456 — largest original a worker or adoptOriginal() reads into memory
  resultDimension: number; // default 5000 — clamp on the cover branch
  animationFrames: number; // default 64 — cap decoded frames (animation-bomb guard)
  processingTimeoutSeconds: number; // default 30, at most 3600 — timeout per decode, resize and encode operation, also on a variantStep's rasterToSharp chain from a raster the module handed over or made from one through sharpToRaster (one read back from a .clone() has none)
  failOn: ResizeFailOn; // default 'error' — a source refused at this level is RESIZE_SOURCE_DAMAGED; not signed
}

export interface ResizeConfig {
  formats: PreviewFormat[]; // generated output formats, e.g. ['jpeg','webp','avif']
  upload: {
    maxBytes: number;
    formats: OriginalFormat[];
    verify: 'none' | 'decode'; // default 'none' — 'decode' also decodes a raster original once before storing it
  };
  maxSize: { width: number; height: number }; // default { 2000, 1200 } (the `fit` cap)
  animated: boolean; // default false — true keeps GIF/WebP frames

  // Options are passed to the engine's encode (SharpEngine: toFormat). Keys are format ids, so hosts
  // with additional codecs can configure them without a module code change.
  encode: {
    formats: Record<string, Record<string, unknown>>;
    sharpen: { cover: boolean; fit: boolean } | false;
    flatten: { formats: string[]; background: string };
  };

  // Decode/decompression-bomb guards.
  limits: ResizeLimits;

  // Variants processed in parallel per queued task or generate() call. Default 4; keep
  // concurrency × the worker's Sharp concurrency ≈ CPU cores.
  concurrency: number;

  cleanup?: boolean; // default true; see README Deleting files
}

// Queue timing: a task queue's timing (MongoTaskQueue / SqsTaskQueue `timing`; in a framework host,
// each entry of `queues` in src/config/resize.ts sets its own queue's). How long locks last is not
// timing: that is the Resizer's `coordination` (CoordinationOptions).
export interface QueueTimingOptions {
  leaseMs: number; // default 60000, at most 2147483647 — the heartbeat renews at leaseMs / 2
  retryBackoffMs: { base: number; max: number }; // default { base: 5000, max: 300000 }
  maxAttempts: number; // default 5 — deliveries before dead-letter (every lease counts, incl. reclaims)
  idlePollMs: number; // default 1000, at most 2147483647 — sleep after an empty poll
  taskTimeoutMs: number; // default 600000, at most 2147483647 — a task running longer is failed (given back when a worker stop came first)
}

// How a Resizer with a task queue coordinates its queued work, in ms
// (`new Resizer({ coordination })`, or `coordination` in a framework host's src/config/resize.ts). Missing
// values take the defaults (defaultCoordination); only the core validates them, when the Resizer
// sets up its task queue. An eager-only Resizer never reads them.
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
   * The queue name of this Resizer's tasks (a key of `queues`), or false for eager only. Missing:
   * 'default' when `queues` has entries, else eager only.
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
  extends ResizeConfig {
  mediaModelName: string; // host media model, e.g. 'File' or 'Media'
  storage?: StorageConfig | StorageSectionOf<D>; // required unless the code passes `storage`
  /**
   * The queue name of this Resizer's tasks (a key of `queues`), or false for eager only. Missing:
   * 'default' when `queues` has entries, else eager only.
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
