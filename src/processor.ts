// Profile rendering shared by inline ensure and queued delivery. Decode once, apply pipeline
// steps, render independently budgeted sizes, encode formats, then atomically commit successful
// rows under the source revision and generation fence. Queued delivery verifies stored coverage;
// cleanup and observers only run after the write's outcome is known.
import type { Catalog } from './catalog.ts';
import {
  deleteUnreferenced,
  drainDeferredCleanup,
  hasDelete,
  refKey,
  requireCleanupStore,
} from './cleanup.ts';
import type {
  DecodeBox,
  Raster,
  RenderOptions,
  SourceDecoder,
  SourceInfo,
} from './contracts/decoder.ts';
import type { ImageEngine } from './contracts/engine.ts';
import type { HookName } from './contracts/hooks.ts';
import type { MediaStore } from './contracts/media.ts';
import type { ResizeMetrics } from './contracts/metrics.ts';
import type { ResizeStorage } from './contracts/storage.ts';
import type { LeasedTask, TaskEvent } from './contracts/taskQueue.ts';
import type { DecoderSet, IdentifiedSource } from './decoderSet.ts';
import {
  ResizeError,
  ResizeGenerateError,
  ResizeMediaError,
  ResizeNoOriginalError,
  ResizeSetupError,
  ResizeStorageError,
} from './errors.ts';
import { expectedOrigin, sameOriginal, storedDims } from './freshness.ts';
import { asBuffer, isBytes } from './helpers/bytes.ts';
import { cleanupDeadline } from './helpers/cleanupClock.ts';
import { hasErrorClass } from './helpers/errorClass.ts';
import { logNeverThrow, notRetryable } from './helpers/log.ts';
import { generationOf, writeExpectation } from './helpers/mediaRevision.ts';
import { randomHex } from './helpers/random.ts';
import { checkRaster } from './helpers/raster.ts';
import type { HookBus } from './hooks.ts';
import { requireMediaId } from './images.ts';
import { errorCodeLabel, NoopMetrics } from './metrics.ts';
import type { PipelineRegistry } from './pipelines.ts';
import {
  type CompiledVariant,
  decodeBox,
  framesToDecode,
  groupBySize,
  planRules,
  planVariants,
  previewMemory,
  RAW_PIXEL_BYTES,
  type VariantPlan,
} from './plan.ts';
import {
  describeRef,
  PreviewRecorder,
  type RowNotKept,
  rowsNotKept,
} from './previewRecorder.ts';
import {
  type EncodedVariant,
  encodeVariant,
  reduceToBox,
  runBeforeSteps,
  runRenderPlans,
  SizedRasters,
  straightAlpha,
} from './render.ts';
import { locatorJson, previewOrigin } from './signatures.ts';
import type {
  InvalidateOpts,
  MediaLike,
  Original,
  Preview,
  PreviewScope,
  ResizeConfig,
  ResizeLimits,
  ResizeLogger,
  StorageRef,
} from './types.d.ts';

/**
 * An unregistered pipeline must not render: its previews would be stored under that pipeline's
 * identity without its steps, and `resolve` would serve them for good (a renamed watermark
 * pipeline during a rolling deploy would lose its watermark). `default` always exists.
 */
function requirePipeline(
  pipelines: PipelineRegistry,
  resizerName: string,
  name: string,
): void {
  if (!pipelines.has(name)) {
    throw new ResizeSetupError(
      `resize: pipeline '${name}' is not registered on Resizer '${resizerName}' — register it in every process that generates previews (API and worker) before using it`,
      { code: 'RESIZE_PIPELINE_UNKNOWN' },
    );
  }
}

const MEDIA_ERROR: ReadonlySet<string> = new Set(['ResizeMediaError']);

/** A module media error (or a subclass of one, told by name) that does not know its media yet. */
function lacksMediaId(err: unknown): err is ResizeMediaError {
  return (
    ResizeError.isResizeError(err) &&
    hasErrorClass(err, MEDIA_ERROR) &&
    fieldOf(err, 'mediaId') === undefined
  );
}

/**
 * The media error, naming its media. The error itself gets the media id (and its message the id),
 * so its class, private state and methods stay as they are. An error that cannot take it (frozen,
 * sealed, a read-only field, a host setter or getter that throws) is wrapped instead: a plain
 * ResizeMediaError with its code and `retryable`, and the error as its cause.
 */
function withMediaId(err: ResizeMediaError, mediaId: string): ResizeMediaError {
  try {
    if (Reflect.set(err, 'mediaId', mediaId) && err.mediaId === mediaId) {
      Reflect.set(err, 'message', `${err.message} (media ${mediaId})`);
      return err;
    }
  } catch {
    // The host's own accessor threw: the error is wrapped below, whatever it was.
  }
  const message = fieldOf(err, 'message');
  const code = fieldOf(err, 'code');
  const retryable = fieldOf(err, 'retryable');
  return new ResizeMediaError(
    `${typeof message === 'string' ? message : 'resize: the source was refused'} (media ${mediaId})`,
    {
      mediaId,
      ...(typeof code === 'string' ? { code } : {}),
      ...(typeof retryable === 'boolean' ? { retryable } : {}),
      cause: err,
    },
  );
}

/** A field of a host error, or undefined when reading it throws. */
function fieldOf(err: object, key: string): unknown {
  try {
    return Reflect.get(err, key);
  } catch {
    return undefined;
  }
}

/**
 * A decode failure as the task reports it: a module error that does not know its media gets the
 * media id (the decoders do not know it), any other module error stays as it is, and anything else
 * is RESIZE_SOURCE_DECODE_FAILED with the original error as its cause (retried).
 */
function sourceError(err: unknown, mediaId: string): unknown {
  if (lacksMediaId(err)) {
    return withMediaId(err, mediaId);
  }
  if (ResizeError.isResizeError(err)) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  return new ResizeMediaError(
    `resize: decoding the source failed for media ${mediaId}: ${message}`,
    { mediaId, code: 'RESIZE_SOURCE_DECODE_FAILED', cause: err },
  );
}

/**
 * "Damaged" holds only when the bytes are the object's and a decoder owns the format. A short
 * download looks like a cut file, and a decoder half-reading a container of a format no decoder of
 * this process lists proves nothing: a rolling deploy must not dead-letter good media.
 */
function decodeFailure(
  err: unknown,
  mediaId: string,
  bytes: Buffer,
  { size, unlistedFormat }: { size?: unknown; unlistedFormat?: string },
): unknown {
  if (ResizeError.isResizeError(err) && err.code === 'RESIZE_SOURCE_DAMAGED') {
    const why =
      typeof size === 'number' && size !== bytes.length
        ? `downloaded ${bytes.length} bytes, the upload stored ${size}`
        : unlistedFormat === undefined
          ? undefined
          : `no decoder in this process lists its stored format '${unlistedFormat}'`;
    if (why !== undefined) {
      return new ResizeMediaError(
        `resize: decoding the source failed for media ${mediaId}: ${why}: ${err.message}`,
        { mediaId, code: 'RESIZE_SOURCE_DECODE_FAILED', cause: err },
      );
    }
  }
  return sourceError(err, mediaId);
}

/** The original's bytes, the decoder that reads them, and what it measured. */
interface LoadedSource {
  bytes: Buffer;
  decoder: SourceDecoder;
  info: SourceInfo;
  // The stored length of the upload, to tell a short download from a cut file at render.
  size?: number;
  // The stored format no decoder of this process lists, when one was stored.
  unlistedFormat?: string;
}

/**
 * A deep copy of a storage locator for the storage driver, so a locator the host changes in place
 * does not change the download or the upload's parent. A Mongoose sub-document is copied through
 * its plain form (`toObject()`). The copy keeps the value types a driver reads: plain objects and
 * arrays are copied key by key, a `Buffer` stays a `Buffer` (any other typed array keeps its
 * type) and a `Date` a `Date`; every other value (a class instance such as a bson `ObjectId`, a
 * function) is the same value, as the driver got it before the locator was copied. A Buffer path
 * of a Mongoose sub-document, which `toObject()` turns into a generic bson `Binary` (subtype 0),
 * becomes a `Buffer` of its bytes again, as the live sub-document gives it; a `UUID` (or another
 * Binary subtype) stays as it is, and so does a `Binary` in a plain locator. The origin is signed
 * from signedLocator(), never from this copy.
 */
function copyLocator(ref: StorageRef): StorageRef {
  const fromDocument =
    typeof (ref as { toObject?: unknown } | null)?.toObject === 'function';
  const plain = fromDocument
    ? (ref as { toObject(): unknown }).toObject()
    : ref;
  try {
    return copyValue(plain, new Map(), fromDocument) as StorageRef;
  } catch {
    // A locator that cannot be read through (a getter that throws, say) is kept as it is: the
    // driver then reads it live, as it did before it was copied.
    return plain;
  }
}

/**
 * The bytes of a generic bson `Binary` (duck-typed: no bson import) as a new `Buffer`, or
 * undefined when the value is not one or does not expose its bytes as `buffer` (filled up to
 * `position`). Only the generic subtypes (`0`, which a Mongoose Buffer path uses by default, and
 * the old binary `2`) are bytes; a UUID (subtype 3 or 4) or any other subtype stays as it is.
 */
function binaryBytes(value: object): Buffer | undefined {
  const { _bsontype, sub_type, buffer, position } = value as {
    _bsontype?: unknown;
    sub_type?: unknown;
    buffer?: unknown;
    position?: unknown;
  };
  if (
    _bsontype !== 'Binary' ||
    (sub_type !== 0 && sub_type !== 2) ||
    !ArrayBuffer.isView(buffer)
  ) {
    return undefined;
  }
  const length =
    typeof position === 'number'
      ? Math.min(position, buffer.byteLength)
      : buffer.byteLength;
  return Buffer.from(new Uint8Array(buffer.buffer, buffer.byteOffset, length));
}

/**
 * One value of a locator, copied as copyLocator() describes; `seen` keeps shared and cyclic parts.
 * `fromDocument`: the value comes from a Mongoose `toObject()`, so a generic bson `Binary` in it
 * was a Buffer path and becomes a `Buffer` again (binaryBytes()).
 */
function copyValue(
  value: unknown,
  seen: Map<object, unknown>,
  fromDocument = false,
): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const known = seen.get(value);
  if (known !== undefined) {
    return known;
  }
  if (Buffer.isBuffer(value)) {
    const copy = Buffer.from(value);
    seen.set(value, copy);
    return copy;
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const copy = (value as unknown as { slice(): unknown }).slice();
    seen.set(value, copy);
    return copy;
  }
  if (value instanceof Date) {
    const copy = new Date(value.getTime());
    seen.set(value, copy);
    return copy;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) {
      copy.push(copyValue(item, seen, fromDocument));
    }
    return copy;
  }
  const bytes = fromDocument ? binaryBytes(value) : undefined;
  if (bytes) {
    seen.set(value, bytes);
    return bytes;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // A class instance (an ObjectId, say) is kept by reference.
    return value;
  }
  const copy: Record<string, unknown> = Object.create(proto);
  seen.set(value, copy);
  for (const key of Object.keys(value)) {
    // An own data property, never an assignment: an own `__proto__` key (JSON.parse makes one)
    // stays a key instead of becoming the copy's prototype.
    Object.defineProperty(copy, key, {
      value: copyValue(
        (value as Record<string, unknown>)[key],
        seen,
        fromDocument,
      ),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/**
 * The locator in the form the origin signature reads, taken now: its JSON form under the same
 * `storageRef` key the recipe serializes it under (`toJSON('storageRef')` included). Signing this
 * form gives exactly what the read path computes from the live locator, and a JSON form cannot
 * change in place or fail to copy. A locator whose JSON form is nothing is kept as it is: the
 * recipe leaves it out of every signature, so any value signs the same.
 */
function signedLocator(ref: StorageRef): StorageRef {
  const json = locatorJson(ref);
  return json === undefined ? ref : json;
}

/**
 * A written row as the store check will compare it, with its nested ref copied too:
 * the taps get the row itself, and may change it. A row that cannot be copied stays as it is: the
 * write is done, so this must not fail the call, and the check skips what it cannot read.
 */
function writtenRow(row: Preview): Preview {
  try {
    return {
      ...row,
      storageRef: copyLocator(row.storageRef),
    };
  } catch {
    return row;
  }
}

/**
 * A removed row's ref as generate() reports it, copied: none when the store's row holds no ref or
 * cannot be read, since the write is done and only that row is affected.
 */
function readableRef(row: Preview): StorageRef[] {
  try {
    const ref = copyLocator(row.storageRef);
    return ref == null ? [] : [ref];
  } catch {
    return [];
  }
}

/**
 * What a render reads of the original, taken once: `original` holds the driver's copy of the
 * locator (download and upload parent), `signed` the same original with the locator in the form
 * every signature of this render is computed from.
 */
function snapshotOriginal(original: Original): {
  original: Original;
  signed: Original;
} {
  const { format, width, height, size } = original;
  const rest = {
    ...(format === undefined ? {} : { format }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  };
  return {
    original: {
      storageRef: copyLocator(original.storageRef),
      sourceRevision: original.sourceRevision,
      ...rest,
      ...(size === undefined ? {} : { size }),
    },
    // No `size`: the origin signature must not change on upgrade.
    signed: {
      storageRef: signedLocator(original.storageRef),
      sourceRevision: original.sourceRevision,
      ...rest,
    },
  };
}

/**
 * Download the original once and identify its bytes. The bytes must fit `limits.sourceBytes`: a
 * driver is asked to refuse a larger object before reading it, and one that cannot is caught here,
 * after the memory is spent but before any decoder sees them. The detected format is the truth: a
 * stored format that does not match is logged once and the bytes are rendered as what they are. One
 * frame must fit `limits.sourcePixels`; how many frames are decoded is bounded by the plan.
 */
async function loadSource(
  parts: {
    storage: ResizeStorage;
    decoders: DecoderSet;
    limits: ResizeLimits;
    logger: ResizeLogger;
    who: string; // the start of its log lines: the worker's, or generate()'s
  },
  original: Original,
  mediaId: string,
): Promise<LoadedSource> {
  const { storage, decoders, limits, logger, who } = parts;
  let downloaded: Buffer | Uint8Array;
  try {
    downloaded = await storage.download(original.storageRef, {
      maxBytes: limits.sourceBytes,
    });
  } catch (err) {
    // A driver's refusal cannot name the media; a generate() caller gets it from both refusals.
    throw lacksMediaId(err) ? withMediaId(err, mediaId) : err;
  }
  if (!isBytes(downloaded)) {
    throw new ResizeSetupError(
      `resize: storage.download() resolved with something other than bytes for media ${mediaId} — it must resolve with a Buffer or a Uint8Array`,
      { code: 'RESIZE_STORAGE_DOWNLOAD_INVALID' },
    );
  }
  // Before asBuffer, which copies a Uint8Array: a file about to be refused costs no second copy.
  if (downloaded.byteLength > limits.sourceBytes) {
    throw new ResizeMediaError(
      `resize: source is ${downloaded.byteLength} bytes, over limits.sourceBytes (${limits.sourceBytes}) for media ${mediaId}`,
      { mediaId, code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
    );
  }
  const bytes = asBuffer(downloaded);
  let identified: IdentifiedSource;
  try {
    identified = await decoders.identify(bytes, limits, original.format);
  } catch (err) {
    // No unlisted format here: `identify` already reports damage on one as a missing decoder.
    throw decodeFailure(err, mediaId, bytes, { size: original.size });
  }
  const { decoder, info, mismatch } = identified;
  if (mismatch !== undefined) {
    if (info.format === mismatch.stored) {
      // A host decoder lists a built-in format and refused these bytes; a later decoder read them.
      logNeverThrow(
        logger,
        `${who}: media ${mediaId} is stored as '${mismatch.stored}'; the first decoder listing '${mismatch.stored}' refused these bytes, and another decoder read them`,
        undefined,
        'warn',
      );
    } else {
      const why =
        mismatch.reason === 'unlisted'
          ? 'no decoder lists the stored format'
          : mismatch.reason === 'refused'
            ? 'its decoder refused the bytes'
            : 'its decoder read another of its formats';
      logNeverThrow(
        logger,
        `${who}: media ${mediaId} is stored as '${mismatch.stored}' but its bytes are '${info.format}' (${why}); rendering it as '${info.format}'`,
        undefined,
        'warn',
      );
    }
  }
  if (info.width * info.height > limits.sourcePixels) {
    throw new ResizeMediaError(
      `resize: source ${info.width}×${info.height} exceeds limits.sourcePixels (${limits.sourcePixels}) for media ${mediaId}`,
      { mediaId, code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
    );
  }
  return {
    bytes,
    decoder,
    info,
    size: original.size,
    ...(mismatch?.reason === 'unlisted'
      ? { unlistedFormat: mismatch.stored }
      : {}),
  };
}

/** The decoder's raster at `box`, checked (shape and pixel budget), in straight alpha. */
async function decodeSource(
  source: LoadedSource,
  box: DecodeBox,
  opts: RenderOptions,
  mediaId: string,
): Promise<Raster> {
  try {
    const raster = await source.decoder.render(source.bytes, box, opts);
    // A broken raster is the decoder's contract error: decodeFailure passes it on unchanged.
    checkRaster(raster);
    // A decoder that ignores its box or decodes more frames than asked must not hand the core more
    // pixels than the budget the plan was made for.
    const { width, height, frames = 1 } = raster.info;
    const budget = Math.min(opts.limits.sourcePixels, opts.limits.inputPixels);
    if (width * height * frames > budget) {
      throw new ResizeMediaError(
        `resize: the decoder returned ${width}×${height}×${frames} pixels, over the pixel budget (${budget}) for media ${mediaId}`,
        { mediaId, code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
      );
    }
    return straightAlpha(raster);
  } catch (err) {
    throw decodeFailure(err, mediaId, source.bytes, source);
  }
}

/** The stored row of one encoded and uploaded variant. */
function previewRow(
  plan: VariantPlan,
  encoded: EncodedVariant,
  storageRef: StorageRef,
  stamp: { scope: PreviewScope; origin: string },
): Preview {
  const v = plan.variant;
  return {
    storageRef,
    identity: plan.identity,
    resizer: stamp.scope.resizer,
    pipeline: stamp.scope.pipeline,
    sizeKey: v.sizeKey,
    format: v.format,
    contentType: encoded.contentType,
    // One frame: the encoder reports an animation's frame height.
    actualWidth: encoded.width,
    actualHeight: encoded.height,
    bytes: encoded.data.length,
    createdAt: new Date(),
    origin: stamp.origin,
    encodeSig: v.recipe,
    profileStamp: v.profileStamp,
  };
}

// The observer each task event fires.
const OBSERVER = {
  completed: 'afterTaskComplete',
  failed: 'onTaskFailed',
  deadLettered: 'onTaskDeadLettered',
} as const satisfies Record<TaskEvent, HookName>;

// ---------------------------------------------------------------------------
// The shared core. Both modes receive authoritative compiled profile variants and call
// #renderPending; successful variants are committed atomically under the source/generation fence.
// ---------------------------------------------------------------------------

interface RenderPendingArgs {
  media: MediaLike;
  mediaId: string;
  requested: readonly CompiledVariant[];
  pipeline: string;
  signal?: AbortSignal;
  stop?: AbortSignal; // the worker's stop: the steps' `meta.signal`
  detached?: AbortSignal; // aborts at the stop deadline
  mode: 'task' | 'inline'; // how the variants are recorded on the metrics sink
  taskId?: string; // the queued task's id, in task mode
}

interface RenderPendingResult {
  commitStatus: 'committed' | 'superseded' | 'gone';
  // Rows proven fresh after measuring an original without stored dimensions.
  measuredFresh?: ReadonlyMap<string, Preview>;
  // Previews this call committed.
  generated: Preview[];
  // Copies of the rows of `generated`, and of those the store left out although it holds no row of
  // their identity (its answer can already lack the field it lost), as they were before any
  // observer ran. Empty without a persist.
  written: Preview[];
  // Those removed rows themselves, for onPreviewReplaced, which fires after the cleanup.
  removed: Preview[];
  // What the cleanup may delete after a fresh read: the refs of `removed`, and of every rendered
  // row the store answered it did not store, but not a ref a stored row of this write or the
  // original holds. Empty when the persist did not run; a persist that failed throws instead.
  candidates: StorageRef[];
  // What each failed variant failed with, by identity, in the order they failed.
  failures: Map<string, unknown>;
  // The identities whose failure says no retry can help (`retryable: false`).
  finalFailures: Set<string>;
  // The size every row was signed with, once the original was measured, and the signature of the
  // original this call rendered from.
  originDims?: { width: number; height: number };
  origin?: string;
  // Whether the write backfilled the original dimensions.
  backfilled?: boolean;
}

export interface InlineRenderResult {
  status: 'committed' | 'superseded' | 'gone';
  measuredFresh?: ReadonlyMap<string, Preview>;
  created: Preview[];
  variantFailures: ReadonlyMap<string, unknown>;
}

/** What a queued task did: the variants it asked for, and those this delivery stored. */
export interface ProcessTaskResult {
  requested: number;
  rendered: number;
}

export interface ProcessorDeps {
  catalog: Catalog;
  media: MediaStore;
  storage: ResizeStorage;
  decoders: DecoderSet; // reads the originals: one decode per task
  engine: ImageEngine; // every pixel operation after the decode
  pipelines: PipelineRegistry;
  hooks: HookBus;
  config: ResizeConfig;
  logger: ResizeLogger;
  name: string; // the Resizer's name: part of every preview identity
  // Where each variant is recorded (a Resizer passes its bound sink); default: nothing is recorded.
  metrics?: ResizeMetrics;
  // Whether the files a write leaves unreferenced are deleted, on a storage with delete() (the
  // Resizer's resolved `cleanup`); default true.
  cleanup?: boolean;
  cleanupRetentionMs?: number;
}

const noMetrics = new NoopMetrics();

/**
 * Renders the previews of one Resizer: inline for a caller, or for one queued task. Also fires
 * the task observers and removes stored previews.
 */
export class Processor {
  readonly #deps: ProcessorDeps;
  readonly #recorder: PreviewRecorder;
  readonly #metrics: ResizeMetrics;
  // The resolved `cleanup`: whether the files a write leaves unreferenced are deleted.
  readonly #cleanup: boolean;
  // Whether a media store that dropped the dimension backfill was warned about.
  #warnedBackfill = false;
  // Whether a check of what the store kept that failed was logged.
  #warnedKeptCheck = false;

  constructor(deps: ProcessorDeps) {
    this.#deps = deps;
    this.#metrics = deps.metrics ?? noMetrics;
    this.#cleanup = deps.cleanup ?? true;
    this.#recorder = new PreviewRecorder({
      media: deps.media,
      logger: deps.logger,
    });
  }

  /** Inline rendering of authoritative variants compiled by the profile catalog. */
  async generate(
    media: MediaLike,
    pipeline: string,
    variants: readonly CompiledVariant[],
  ): Promise<InlineRenderResult> {
    const { media: mediaStore, name, pipelines, storage } = this.#deps;
    const mediaId = requireMediaId(media);
    if (media.original?.storageRef == null) {
      throw new ResizeNoOriginalError(mediaId);
    }
    requirePipeline(pipelines, name, pipeline);
    const pending = await this.#renderPending({
      media,
      mediaId,
      requested: variants,
      pipeline,
      mode: 'inline',
    });
    const fresh =
      this.#cleanup && hasDelete(storage) && pending.candidates.length > 0
        ? await Promise.try(() => mediaStore.loadMedia(mediaId)).catch(
            (err: unknown) => {
              logNeverThrow(
                this.#deps.logger,
                `resize ensure: could not reload media ${mediaId} after its write`,
                err,
                'warn',
              );
              return undefined;
            },
          )
        : undefined;
    await this.#afterPersist(mediaId, 'resize ensure', pending, fresh);
    return {
      status: pending.commitStatus,
      measuredFresh:
        pending.commitStatus === 'committed'
          ? pending.measuredFresh
          : undefined,
      created: pending.commitStatus === 'committed' ? pending.generated : [],
      variantFailures: pending.failures,
    };
  }

  /** Atomically advance the generation and remove this resizer's stored profile previews. */
  async invalidate(opts: InvalidateOpts): Promise<StorageRef[]> {
    const result = await this.#deps.media.invalidatePreviews({
      mediaId: opts.mediaId,
      resizer: this.#deps.name,
      pipeline: opts.pipeline,
      ...(this.#cleanup && hasDelete(this.#deps.storage)
        ? { cleanup: { notBefore: this.#deleteAfter() } }
        : {}),
    });
    return result.removed.map((row) => row.storageRef);
  }

  #deleteAfter(): Date {
    const retention =
      this.#deps.cleanupRetentionMs ??
      this.#deps.config.cleanupRetentionMs ??
      86_400_000;
    if (
      !Number.isSafeInteger(retention) ||
      retention < 0 ||
      retention > 8.64e15 - Date.now()
    ) {
      throw new ResizeSetupError(
        'resize: cleanupRetentionMs must be a non-negative safe integer within the Date range',
        { code: 'RESIZE_CONFIG_INVALID' },
      );
    }
    return cleanupDeadline(retention);
  }

  async drainCleanup(opts: { mediaId: string; now?: Date; limit?: number }) {
    return drainDeferredCleanup({
      ...opts,
      media: this.#deps.media,
      storage: this.#deps.storage,
      resizer: this.#deps.name,
    });
  }

  /** Explicit security revocation: fence in-flight renders, then delete the removed URLs now. */
  async revoke(opts: { mediaId: string; pipeline?: string }) {
    const { media, storage, name } = this.#deps;
    if (!hasDelete(storage)) {
      throw new ResizeSetupError(
        'resize: revocation needs storage.delete(ref)',
        { code: 'RESIZE_STORAGE_DELETE_MISSING' },
      );
    }
    requireCleanupStore(media);
    const result = await media.invalidatePreviews({
      ...opts,
      resizer: name,
      cleanup: { notBefore: cleanupDeadline(0) },
      revoke: true,
    });
    const deleted = await drainDeferredCleanup({
      media,
      storage,
      resizer: name,
      mediaId: opts.mediaId,
      pipeline: opts.pipeline,
      limit: Number.MAX_SAFE_INTEGER,
    });
    return { ...deleted, status: result.status };
  }

  /**
   * One queued task: the core, then a check that the store kept what this delivery wrote and that
   * every requested identity is stored fresh. The worker loop (src/consumer.ts) runs it through the
   * worker; it SUCCEEDS by returning and FAILS by throwing (which engages the queue's retry →
   * dead-letter). It takes no locks: the lease keeps the task to one worker at a time, and the media
   * store keeps one row per preview identity. It resolves how many variants the task asked for and
   * how many this delivery stored.
   */
  async processTask(
    task: LeasedTask,
    opts: {
      signal?: AbortSignal;
      stop?: AbortSignal;
      detached?: AbortSignal;
    } = {},
  ): Promise<ProcessTaskResult> {
    const { catalog, logger, media: mediaStore, name } = this.#deps;

    // Load the media doc. A deleted media row is a logged no-op success (the queue completes it),
    // but a live row whose persisted original is absent/malformed is a terminal media error. In
    // particular, `{ original: {} }` must not reach storage.download: it has no usable locator and
    // retrying it cannot make the source appear.
    const media = await mediaStore.loadMedia(task.mediaId);
    if (!media) {
      logNeverThrow(
        logger,
        `resize worker: media ${task.mediaId} missing (no doc) — no-op complete`,
        undefined,
        'info',
      );
      return { requested: task.previews.length, rendered: 0 };
    }
    if (media.original?.storageRef == null) {
      throw new ResizeNoOriginalError(task.mediaId);
    }
    const scope: PreviewScope = { resizer: name, pipeline: task.pipeline };
    const generation = generationOf(media, scope);
    const { requested, mismatch } = catalog.taskVariants(
      media,
      scope,
      task.previews,
    );
    if (requested.length === 0 && task.previews.length > 0) {
      return { requested: task.previews.length, rendered: 0 };
    }
    // The original as the render finds it, taken now: a store's cached document can change under
    // this task, in place too, and would then look the same as its reload.
    const { signed: held } = snapshotOriginal(media.original);
    const pending = await this.#renderPending({
      media,
      mediaId: task.mediaId,
      requested,
      pipeline: task.pipeline,
      signal: opts.signal,
      stop: opts.stop,
      detached: opts.detached,
      mode: 'task',
      taskId: task.taskId,
    }).catch(async (err: unknown) => {
      // A final failure says nothing about an original that replaced the one it came from: the next
      // delivery renders the new one. Only a final failure pays for this read, and a reload that
      // fails, or a media that is gone, proves no replacement.
      const replaced =
        notRetryable(err) &&
        (await Promise.try(() => mediaStore.loadMedia(task.mediaId))
          .then((now) => !!now && !sameOriginal(held, now.original))
          .catch(() => false));
      if (!replaced) {
        throw err;
      }
      const missing = requested.map((v) => catalog.identity(scope, v));
      throw new ResizeGenerateError({
        mediaId: task.mediaId,
        failed: missing.length,
        requested: missing.length,
        missing,
        message: `resize worker: task for media ${task.mediaId} is incomplete (its original was replaced while it ran); missing ${missing.join(', ')} — failing for retry/dead-letter`,
        code: 'RESIZE_WORKER_INCOMPLETE',
        cause: err,
      });
    });
    const {
      generated,
      written,
      failures,
      finalFailures,
      originDims,
      origin,
      backfilled,
    } = pending;

    // A queued task is complete only when every requested identity is now persisted fresh. Re-read
    // once so the rows of a concurrent worker running the same task (after an expired lease) count:
    // a variant that failed here may be stored there. Our own generated rows are included too:
    // the persist returned successfully before #renderPending returned. A row of the identity with
    // other signatures (another worker's, made with other settings) does not count, so the task
    // fails and its retry replaces that row. The cleanup deletes after this read, and keeps every
    // file when it fails.
    let refreshed: MediaLike | null;
    try {
      refreshed = await mediaStore.loadMedia(task.mediaId);
    } catch (err) {
      await this.#afterPersist(
        task.mediaId,
        'resize worker',
        pending,
        undefined,
        opts.detached,
      );
      throw err;
    }
    await this.#afterPersist(
      task.mediaId,
      'resize worker',
      pending,
      refreshed,
      opts.detached,
    );
    if (!refreshed) {
      logNeverThrow(
        logger,
        `resize worker: media ${task.mediaId} was deleted while processing — no-op complete`,
        undefined,
        'info',
      );
      return { requested: requested.length, rendered: 0 };
    }
    // A competing writer can win just one identity and fence our entire batch.
    // Only a change of source or generation makes the remaining demand obsolete.
    if (
      held.sourceRevision !== refreshed.original?.sourceRevision ||
      generation !== generationOf(refreshed, scope)
    ) {
      return { requested: requested.length, rendered: 0 };
    }
    if (
      backfilled &&
      !storedDims(refreshed.original) &&
      !this.#warnedBackfill
    ) {
      this.#warnedBackfill = true;
      logNeverThrow(
        logger,
        `resize worker: the media store did not record the original's dimensions of media ${task.mediaId} — a MediaStore must save backfillDims in commit`,
        undefined,
        'warn',
      );
    }
    // The coverage below counts this worker's own rows, so it cannot see a store that lost a field
    // of them. Rows are compared with what was written, not with the current settings: a settings
    // change or a swapped original is staleness, and must not raise this.
    const notKept = this.#checkKept(task, written, refreshed);
    if (notKept.length > 0) {
      const fields = [...new Set(notKept.flatMap((row) => row.fields))].join(
        ', ',
      );
      const rows = notKept
        .map((row) => `${row.identity} (${row.fields.join(', ')})`)
        .join('; ');
      // The fields come before the row list: a dead line cuts the error's text at 1000 characters.
      throw new ResizeSetupError(
        `resize worker: the media store did not keep ${fields} of ${notKept.length} preview row(s) of media ${task.mediaId}, so reads may render them again and again — a MediaStore must store and return storageRef, origin, encodeSig, sizeKey, format, contentType, resizer and pipeline as given: ${rows}`,
        { code: 'RESIZE_MEDIA_ROW_NOT_KEPT', retryable: false },
      );
    }
    const covered = catalog.freshIdentities(
      refreshed,
      scope,
      storedDims(refreshed.original) ?? originDims,
    );
    const missing = requested.filter(
      (preview) => !covered.has(catalog.identity(scope, preview)),
    );
    if (missing.length > 0) {
      const missingIdentities = missing.map((preview) =>
        catalog.identity(scope, preview),
      );
      // Dead at once only when another delivery could change nothing: a variant missing for any
      // other reason (a retryable failure, a row the store left out) may still be made, and a
      // failure says nothing about an original that replaced the one it was rendered from.
      const sameOriginal =
        origin !== undefined &&
        expectedOrigin(
          refreshed.original,
          storedDims(refreshed.original) ?? originDims,
        ) === origin;
      const allFinal =
        sameOriginal &&
        missingIdentities.every((identity) => finalFailures.has(identity));
      // A task row outlives the logs, so the error says why: the first failure of a variant that is
      // still missing (a variant another worker stored meanwhile no longer matters).
      const failed = [...failures]
        .filter(([identity]) => missingIdentities.includes(identity))
        .map(([, failure]) => failure);
      const counted =
        failed.length > 1
          ? ` (${failed.length} variants failed, the first is the cause)`
          : '';
      throw new ResizeGenerateError({
        mediaId: task.mediaId,
        failed: Math.max(failures.size, missing.length),
        requested: requested.length,
        missing: missingIdentities,
        message: `resize worker: task for media ${task.mediaId} is incomplete${counted}; missing ${missingIdentities.join(', ')} — failing for retry/dead-letter`,
        code: 'RESIZE_WORKER_INCOMPLETE',
        retryable: !allFinal,
        cause: failed[0],
      });
    }
    // Preserve compatible work before reporting an identity that has no local recipe.
    if (mismatch) {
      throw mismatch;
    }
    return { requested: requested.length, rendered: generated.length };
  }

  /**
   * What the store did not keep of the rows this delivery wrote. A check that cannot
   * read what came back must not fail the task, which then keeps its result.
   */
  #checkKept(
    task: LeasedTask,
    written: Preview[],
    refreshed: MediaLike,
  ): RowNotKept[] {
    const { logger } = this.#deps;
    try {
      const { previews } = refreshed;
      return rowsNotKept(written, previews);
    } catch (err) {
      if (!this.#warnedKeptCheck) {
        this.#warnedKeptCheck = true;
        logNeverThrow(
          logger,
          `resize worker: could not check what the media store kept of media ${task.mediaId}; the task keeps its result`,
          err,
          'warn',
        );
      }
      return [];
    }
  }

  /**
   * A completed task's observer gets no error.
   */
  async notify(
    event: TaskEvent,
    task: LeasedTask,
    error?: unknown,
  ): Promise<void> {
    const { hooks } = this.#deps;
    if (event === 'completed') {
      await hooks.runObservers(OBSERVER[event], task);
    } else {
      await hooks.runObservers(OBSERVER[event], task, error);
    }
  }

  /**
   * After the fresh read that follows a persist (`fresh`: the media, null when it is gone, undefined
   * when the read failed): delete the candidates that no row and not the original names
   * (src/cleanup.ts), then fire onPreviewReplaced over the removed rows. No delete starts once `detached` (the task's stop
   * deadline; inline ensure has none) has aborted.
   */
  async #afterPersist(
    mediaId: string,
    who: string,
    pending: Pick<RenderPendingResult, 'candidates' | 'removed'>,
    fresh: MediaLike | null | undefined,
    detached?: AbortSignal,
  ): Promise<void> {
    const { hooks, logger, storage } = this.#deps;
    const deferred = new Set(
      pending.removed.flatMap((row) => readableRef(row).map(refKey)),
    );
    await deleteUnreferenced({
      storage,
      logger,
      enabled: this.#cleanup,
      who,
      mediaId,
      candidates: pending.candidates.filter(
        (ref) => !deferred.has(refKey(ref)),
      ),
      fresh,
      detached,
    });
    if (
      this.#deps.media.pendingCleanup &&
      this.#cleanup &&
      pending.removed.length > 0 &&
      (this.#deps.cleanupRetentionMs ??
        this.#deps.config.cleanupRetentionMs) === 0 &&
      !detached?.aborted
    ) {
      try {
        await this.drainCleanup({ mediaId });
      } catch (error) {
        // The replacement and its retirement records are already committed. A failed drain
        // must neither turn that write into a failure nor suppress its replacement observers.
        logNeverThrow(
          logger,
          `${who}: could not drain retired preview files of media ${mediaId}; pending cleanup will be retried`,
          error,
          'warn',
        );
      }
    }
    for (const row of pending.removed) {
      await hooks.runObservers('onPreviewReplaced', row);
    }
  }

  async #renderPending(args: RenderPendingArgs): Promise<RenderPendingResult> {
    const {
      media,
      mediaId,
      requested,
      pipeline: pipelineName,
      signal,
      stop,
      detached,
      mode,
      taskId,
    } = args;
    const {
      catalog,
      config,
      decoders,
      engine,
      hooks,
      logger,
      name,
      pipelines,
      storage,
    } = this.#deps;
    const { limits } = config;
    // An inline failure is the caller's, and no worker is involved: its lines must not claim one.
    const who = mode === 'inline' ? 'resize ensure' : 'resize worker';

    // Before any download or decode, in both modes; the queue retries it like any failure.
    requirePipeline(pipelines, name, pipelineName);

    let generated: Preview[] = [];
    let removed: Preview[] = [];
    let candidates: StorageRef[] = [];
    let written: Preview[] = [];
    let commitStatus: RenderPendingResult['commitStatus'] = 'committed';
    let measuredFresh: ReadonlyMap<string, Preview> | undefined;
    const failures = new Map<string, unknown>();
    const finalFailures = new Set<string>();
    const nothing = (): RenderPendingResult => ({
      commitStatus,
      measuredFresh,
      generated,
      written: [],
      removed: [],
      candidates: [],
      failures,
      finalFailures,
    });

    // Nothing requested (e.g. inline re-run where everything is already fresh) → no download.
    if (requested.length === 0) {
      return nothing();
    }

    if (media.original?.storageRef == null) {
      // Callers guard this, but never assume — a media without an original has nothing to
      // resize from.
      return nothing();
    }
    // The original as the render found it, read once before any await: the host may replace it
    // while its bytes download, and the download, the origin every row records, the stored
    // dimensions and the upload's parent must all describe the bytes that were rendered.
    const { original, signed } = snapshotOriginal(media.original);
    const atStart: MediaLike = {
      original: signed,
      previews: media.previews,
      resizeGenerations: { ...media.resizeGenerations },
    };
    const scopeAtStart = { resizer: name, pipeline: pipelineName };
    const expectation = writeExpectation(
      { ...atStart, original },
      scopeAtStart,
    );
    const generation = generationOf(atStart, scopeAtStart);

    // The fresh stored identities are done (the DB check that makes re-runs idempotent); a stale
    // one renders again. Stored previews keep their own scope, so another pipeline's rendering
    // never counts as done here. Without stored dimensions no row is proven fresh yet: the
    // measured original decides below.
    const scope: PreviewScope = { resizer: name, pipeline: pipelineName };
    const freshAtLoad = catalog.freshIdentities(atStart, scope);
    const notFresh = requested.filter(
      (v) => !freshAtLoad.has(catalog.identity(scope, v)),
    );
    // One variant on the metrics sink: its time, its outcome, and the bytes it uploaded.
    const metrics = this.#metrics;
    const recordVariant = (
      identity: string,
      format: string,
      ms: number,
      outcome: 'stored' | 'failed',
      extra: { code?: string; bytes?: number } = {},
    ): void => {
      metrics.timing(
        'resize.variant',
        ms,
        {
          pipeline: pipelineName,
          format,
          mode,
          outcome,
          ...(extra.code === undefined ? {} : { code: extra.code }),
        },
        {
          mediaId,
          identity,
          ...(taskId === undefined ? {} : { taskId }),
        },
      );
      if (extra.bytes !== undefined) {
        metrics.count('resize.variant.bytes', extra.bytes, {
          pipeline: pipelineName,
          format,
        });
      }
    };
    // Only compiled catalog variants reach this method; startup verifies their encoders.
    let pending = notFresh;
    // Everything requested is already fresh or cannot be encoded: no download.
    if (pending.length === 0) {
      return nothing();
    }

    let source: LoadedSource | undefined = await loadSource(
      { storage, decoders, limits, logger, who },
      original,
      mediaId,
    );
    const { info } = source;

    // The dimensions the media holds: the stored pair (both numbers, as the read path counts
    // them), or, when the original never recorded it, the decoded source's display size (which
    // the persist below backfills). Every row's origin is signed with them, persisted or not, so
    // the rows of one original always share one origin.
    const stored = storedDims(original);
    // At least one pixel a side, as the plan rounds sides: a vector source may be fractional.
    const mediaDims = stored ?? {
      width: Math.max(1, Math.round(info.width)),
      height: Math.max(1, Math.round(info.height)),
    };
    const backfillDims = stored === undefined ? mediaDims : undefined;
    const origin = previewOrigin(
      signed.storageRef,
      mediaDims,
      signed.sourceRevision,
    );
    // Nothing to render, but the dimensions are recorded, so the next read proves the rows
    // fresh without this download.
    const measuredOnly = async (): Promise<RenderPendingResult> => {
      if (backfillDims) {
        const recorded = await this.#recorder.record(mediaId, [], {
          backfillDims,
          detached,
          expectation,
        });
        if (recorded.failure) {
          throw recorded.failure.error;
        }
        commitStatus = recorded.status;
      }
      return {
        ...nothing(),
        originDims: mediaDims,
        origin,
        backfilled: !!backfillDims,
      };
    };
    if (stored === undefined) {
      // Measured now, before any pixel decode: the rows signed with this size are fresh after all.
      const fresh = catalog.splitStored(atStart, scope, mediaDims).fresh;
      measuredFresh = fresh;
      pending = pending.filter((v) => !fresh.has(catalog.identity(scope, v)));
      if (pending.length === 0) {
        return await measuredOnly();
      }
    }
    // The Resizer freezes image settings, pipelines and compiled profile variants at setup.
    const engineOptions = { limits, signal };
    const pipeline = pipelines.get(pipelineName);
    const { beforeSteps = [], steps = [] } = pipeline;
    const rules = planRules(config, scope, pipeline, engine.animatedFormats);
    let plans = planVariants(info, pending, rules);

    // An enlarged drawing is not the small one with more pixels: a stroke may not scale, and a heavy
    // filter may not finish in time. So the outputs up to a vector's own size have a raster of their
    // own, whatever the other profiles enlarge. The beforeSteps run once, on one raster for all.
    const splits = info.vector === true && beforeSteps.length === 0;
    const enlarged = ({ size }: VariantPlan) =>
      splits &&
      (size.width > Math.max(1, Math.round(info.width)) ||
        size.height > Math.max(1, Math.round(info.height)));

    // The raw pixels a preview made from a decode of `box` holds, and the most it may hold.
    const memoryLimit = limits.previewMemoryBytes ?? Number.POSITIVE_INFINITY;
    const memoryIn = (plan: VariantPlan, box: DecodeBox) =>
      previewMemory(plan, box, steps.length > 0);
    const boxOf = (
      from: SourceInfo,
      sharing: readonly VariantPlan[],
      atLeastOwnSize: boolean,
    ) =>
      decodeBox(from, sharing, {
        atLeastOwnSize,
        pixelBudget: Math.floor(
          Math.min(limits.sourcePixels, limits.inputPixels) /
            framesToDecode(sharing),
        ),
      });
    // Every sampling pass must be stable across request subsets and cache hits. So the box comes
    // from all the profiles of the pipeline, apart from those that are over the memory limit.
    // Raster beforeSteps see the full source. Size their reduction from the step
    // result, since a crop can change which profile needs the largest scale.
    const pipelineBox = (
      from: SourceInfo,
      atLeastOwnSize: boolean,
      memoryOf: (plan: VariantPlan) => number,
      ofEnlarged = false,
    ) =>
      boxOf(
        from,
        planVariants(from, catalog.forDecode(pipelineName), rules).filter(
          (plan) =>
            enlarged(plan) === ofEnlarged && memoryOf(plan) <= memoryLimit,
        ),
        atLeastOwnSize,
      );
    const variantFailed = (
      plan: VariantPlan,
      err: unknown,
      started: number,
    ) => {
      // One bad variant must not fail the whole task; the caller decides what the failures mean.
      // A media error from the pixel work (an SVG output) does not know its media: add it.
      const failure = lacksMediaId(err) ? withMediaId(err, mediaId) : err;
      // A warning: the task may still succeed, and a task's `error` line is its dead line. An
      // inline caller receives per-variant failures.
      logNeverThrow(
        logger,
        `${who}: variant ${plan.identity} failed for media ${mediaId}`,
        failure,
        'warn',
      );
      failures.set(plan.identity, failure);
      if (notRetryable(failure)) {
        finalFailures.add(plan.identity);
      }
      recordVariant(
        plan.identity,
        plan.variant.format,
        performance.now() - started,
        'failed',
        errorCodeLabel(failure),
      );
    };
    /** Fails each pending variant that needs more raw pixels than the limit, and plans the rest. */
    const refuseOverLimit = (
      from: SourceInfo,
      memoryOf: (plan: VariantPlan) => number,
    ) => {
      const started = performance.now();
      plans = planVariants(from, pending, rules).filter((plan) => {
        const needed = memoryOf(plan);
        if (needed <= memoryLimit) {
          return true;
        }
        const error = new ResizeMediaError(
          `resize: preview ${plan.identity} needs ${needed} bytes of raw pixels (source ${from.width}×${from.height}, frames ${plan.size.frames ?? 1}), over limits.previewMemoryBytes (${memoryLimit}) for media ${mediaId}`,
          { mediaId, code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
        );
        variantFailed(plan, error, started);
        return false;
      });
      pending = plans.map(({ variant }) => variant);
    };
    const hasBeforeSteps = beforeSteps.length > 0;
    // Resampling a GIF stack in the decoder can change the first frame when more
    // pages are requested. Let renderSize resize each budgeted frame separately.
    const wholeSource =
      !info.vector && (hasBeforeSteps || (rules.animate && info.animated))
        ? { width: info.width, height: info.height }
        : undefined;
    const { decoder } = source;
    const decodeMemory = (plan: VariantPlan, box: DecodeBox) => {
      if (memoryLimit === Number.POSITIVE_INFINITY) {
        return 0;
      }
      const decoded = decoders.rasterSize(decoder, box, info, limits);
      // The beforeSteps hold a second copy, and decide the size the previews are made from.
      return hasBeforeSteps
        ? RAW_PIXEL_BYTES * 2 * decoded.width * decoded.height
        : memoryIn(plan, decoded);
    };
    const ownBox = (plan: VariantPlan) =>
      wholeSource ?? boxOf(info, [plan], hasBeforeSteps);
    const ownMemory = (plan: VariantPlan) => decodeMemory(plan, ownBox(plan));
    refuseOverLimit(info, ownMemory);
    if (pending.length === 0) {
      return await measuredOnly();
    }
    // The outputs that share one decode. Within the memory limit that is every output of a kind.
    // Otherwise a preview that does not fit beside the shared raster has a decode of its own, and a
    // still does not wait beside the frames of an animation.
    let passes: { box: DecodeBox; plans: VariantPlan[] }[] = [];
    for (const kind of [false, true]) {
      const members = plans.filter((plan) => enlarged(plan) === kind);
      if (members.length === 0) {
        continue;
      }
      const shared =
        wholeSource ?? pipelineBox(info, hasBeforeSteps, ownMemory, kind);
      const groups = new Map<
        string,
        { box: DecodeBox; plans: VariantPlan[] }
      >();
      for (const plan of members) {
        const box =
          decodeMemory(plan, shared) <= memoryLimit ? shared : ownBox(plan);
        const frames =
          memoryLimit === Number.POSITIVE_INFINITY ? 0 : plan.size.frames;
        const key = `${box.width}x${box.height}x${frames ?? 1}`;
        const group = groups.get(key);
        if (group) {
          group.plans.push(plan);
        } else {
          groups.set(key, { box, plans: [plan] });
        }
      }
      passes.push(...groups.values());
    }
    const decode = (
      loaded: LoadedSource,
      pass: { box: DecodeBox; plans: readonly VariantPlan[] },
    ) =>
      decodeSource(
        loaded,
        pass.box,
        {
          limits,
          signal,
          source: info,
          frames: framesToDecode(pass.plans),
        },
        mediaId,
      );
    let raster: Raster | undefined;
    while (!raster) {
      const started = performance.now();
      try {
        raster = await decode(source, passes[0]);
      } catch (err) {
        // The memory limit splits the outputs by the request, so each decode fails for itself.
        if (
          passes.length < 2 ||
          memoryLimit === Number.POSITIVE_INFINITY ||
          signal?.aborted
        ) {
          throw err;
        }
        for (const plan of passes[0].plans) {
          variantFailed(plan, err, started);
        }
        passes = passes.slice(1);
      }
    }
    if (passes.length < 2) {
      // The encoded original is not read again: drop it before the pixel work.
      source = undefined;
    }

    if (hasBeforeSteps) {
      const rendered = {
        width: raster.info.width,
        height: raster.info.height,
      };
      let stepping: Promise<Raster> | undefined = runBeforeSteps(
        raster,
        beforeSteps,
        { media, source: info, signal: stop },
      );
      // While the steps run, runBeforeSteps holds the only reference to the decoded raster, so
      // it is freed as soon as the first step resolves.
      raster = undefined;
      raster = await stepping;
      // A settled promise keeps its value, and the suspended frame keeps the promise: drop it, so
      // the full-size step result is freed once reduceToBox below has replaced it.
      stepping = undefined;
      const { width, height } = raster.info;
      if (width * height > Math.min(limits.sourcePixels, limits.inputPixels)) {
        throw new ResizeMediaError(
          `resize: processed source exceeds pixel limits for media ${mediaId}`,
          { mediaId, code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
        );
      }
      // A step that changed the size made a new image. A vector's decoded pixels may be denser
      // because of a sibling profile: plan from the result's natural size, not that decode size.
      let planned = info;
      if (width !== rendered.width || height !== rendered.height) {
        planned = {
          ...info,
          width: info.vector ? (width / rendered.width) * info.width : width,
          height: info.vector
            ? (height / rendered.height) * info.height
            : height,
          pages: 1,
          animated: false,
        };
        plans = planVariants(planned, pending, rules);
      }
      // Vectors already use the pipeline's raster size. Keep their full step result.
      const alone = (plan: VariantPlan) =>
        memoryIn(
          plan,
          info.vector ? { width, height } : boxOf(planned, [plan], false),
        );
      const box = info.vector
        ? { width, height }
        : pipelineBox(planned, false, alone);
      refuseOverLimit(planned, (plan) =>
        Math.max(alone(plan), memoryIn(plan, box)),
      );
      if (pending.length === 0) {
        return await measuredOnly();
      }
      if (!info.vector) {
        raster = await reduceToBox(raster, box, engine, engineOptions);
      }
      // The beforeSteps run once, so there is one raster for all.
      passes = [{ box, plans }];
    }

    const encodeOptions = {
      steps,
      encode: config.encode,
      limits,
      engine,
      media,
      source: info,
      signal,
      stop,
    };
    // Each variant's stored row, by plan; read back in request order after the pool.
    const rows = new Map<VariantPlan, Preview>();
    // How long each rendered variant took, from the wait for its size's resized pixels (one resize,
    // shared by the formats of that size) through its encode to the end of its upload. It is
    // recorded once the persist says what became of the row.
    const durations = new Map<VariantPlan, number>();
    const renderVariant = async (
      sized: SizedRasters,
      plan: VariantPlan,
    ): Promise<void> => {
      const started = performance.now();
      try {
        let encoded: EncodedVariant;
        try {
          encoded = await encodeVariant(
            await sized.get(plan.size),
            plan,
            encodeOptions,
          );
        } finally {
          // Released after the encode, not after the upload: the last variant of a size does not
          // keep its sized raster during the upload.
          sized.release(plan.size);
        }
        // Past the stop deadline no upload starts: the variant gets no row, no failure and no line.
        if (detached?.aborted) {
          return;
        }
        const ref = await storage.upload({
          key: `previews/${randomHex()}.${encoded.format}`,
          body: encoded.data,
          contentType: encoded.contentType,
          visibility: 'public',
          parentRef: original.storageRef,
        });
        if (ref == null) {
          throw new ResizeStorageError(
            'resize: storage returned an invalid preview locator',
            { code: 'RESIZE_PREVIEW_STORAGE_REF_INVALID' },
          );
        }
        durations.set(plan, performance.now() - started);
        rows.set(plan, previewRow(plan, encoded, ref, { scope, origin }));
      } catch (err) {
        variantFailed(plan, err, started);
      }
    };

    // Bounded pool over the variants (NOT unbounded Promise.all), each size's variants together,
    // so at most `concurrency` sized rasters are held at once; between variants stop launching new
    // ones if the lease was lost (best-effort — correctness holds via the fencing token).
    const renderPass = async (
      pass: readonly VariantPlan[],
      sized: SizedRasters,
    ): Promise<void> => {
      await runRenderPlans(
        groupBySize(pass),
        {
          concurrency: config.concurrency,
          // The decoded pixels stay in memory beside the previews.
          pixelBudget: Math.min(
            limits.sourcePixels,
            limits.inputPixels,
            memoryLimit / RAW_PIXEL_BYTES - sized.sourcePixels,
          ),
          steps: steps.length > 0,
          signal,
        },
        (plan) => renderVariant(sized, plan),
      );
      sized.clear();
    };
    // Only the SizedRasters holds the raster. It is cleared once its variants are done, so the next
    // pass, the persist and the observers below do not keep the pixels alive.
    const sizedOf = (pass: readonly VariantPlan[], pixels: Raster) =>
      new SizedRasters(pixels, pass, engine, engineOptions);
    const [first, ...others] = passes;
    const sized = sizedOf(first.plans, raster);
    raster = undefined;
    await renderPass(first.plans, sized);
    for (const pass of others) {
      if (!source || signal?.aborted) {
        break;
      }
      const started = performance.now();
      let next: SizedRasters | undefined;
      try {
        next = sizedOf(pass.plans, await decode(source, pass));
      } catch (err) {
        // What is rendered stays: report only the outputs of this decode as failed.
        for (const plan of pass.plans) {
          variantFailed(plan, err, started);
        }
      }
      if (pass === others.at(-1)) {
        source = undefined;
      }
      if (next) {
        await renderPass(pass.plans, next);
      }
    }
    // The rows in request order, whatever order the pool finished them in.
    const rendered = plans.flatMap((plan) => {
      const row = rows.get(plan);
      return row ? [{ plan, row }] : [];
    });
    generated = rendered.map(({ row }) => row);
    for (const row of generated) {
      row.sourceRevision = signed.sourceRevision;
      row.generation = generation;
    }

    // One atomic commit includes every successful variant and any dimension backfill.
    if (generated.length > 0 || backfillDims) {
      const recorded = await this.#recorder.record(mediaId, generated, {
        backfillDims,
        detached,
        expectation,
        ...(this.#cleanup && hasDelete(storage)
          ? { cleanup: { notBefore: this.#deleteAfter() } }
          : {}),
      });
      if (recorded.failure) {
        for (const { plan } of rendered) {
          recordVariant(
            plan.identity,
            plan.variant.format,
            durations.get(plan) ?? 0,
            'failed',
            errorCodeLabel(recorded.failure.error),
          );
        }
        throw recorded.failure.error;
      }
      commitStatus = recorded.status;
      generated = recorded.stored;
      const kept = new Set(
        generated.map((row) => catalog.identity(scope, row)),
      );
      for (const { plan, row } of rendered) {
        recordVariant(
          plan.identity,
          plan.variant.format,
          durations.get(plan) ?? 0,
          kept.has(plan.identity) ? 'stored' : 'failed',
          kept.has(plan.identity) ? { bytes: row.bytes } : {},
        );
      }
      const held = new Set([...generated, original].map(describeRef));
      removed = recorded.removed.filter((row) => !held.has(describeRef(row)));
      written = generated.map(writtenRow);
      candidates = [
        ...removed.flatMap(readableRef),
        ...rendered.flatMap(({ row, plan }) =>
          kept.has(plan.identity) || held.has(describeRef(row))
            ? []
            : readableRef(row),
        ),
      ];
      for (const preview of generated) {
        await hooks.runObservers('onPreviewGenerated', preview);
      }
    }

    return {
      generated,
      commitStatus,
      measuredFresh,
      written,
      removed,
      candidates,
      failures,
      finalFailures,
      originDims: mediaDims,
      origin,
      backfilled: !!backfillDims,
    };
  }
}
