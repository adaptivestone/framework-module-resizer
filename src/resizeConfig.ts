// Pure validation of a complete resize config. It reads no framework state; the framework
// adapter (src/framework/config.ts) loads the config from the app and checks mediaModelName.
import { ResizeConfigError } from './errors.ts';
import { mergeImageConfig } from './factory/image.ts';
import { MAX_TIMER_MS } from './helpers/sleep.ts';
import type {
  QueueTimingOptions,
  ResizeConfig,
  ResizeFailOn,
} from './types.d.ts';

const invalid = (message: string, code: string): never => {
  throw new ResizeConfigError(message, { code });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const overTimerLimit = (value: unknown): boolean =>
  typeof value === 'number' && value > MAX_TIMER_MS;

// The longest timeout Sharp accepts: above it every Sharp call throws, so every upload and render
// fails. It also keeps the timer of an SVG render, this many seconds in ms, within a timer's limit.
const MAX_PROCESSING_TIMEOUT_SECONDS = 3600;

const FAIL_ON_LEVELS: ReadonlySet<unknown> = new Set([
  'none',
  'truncated',
  'error',
  'warning',
] satisfies ResizeFailOn[]);

// Removed image settings. Framework merging keeps unknown keys, so an upgraded
// host would otherwise lose these settings silently (e.g. webpAvifOnly: jpeg output returns).
const REMOVED_KEYS: Record<string, string> = {
  webpAvifOnly: 'profiles.<name>.formats',
  formats: 'profiles.<name>.formats',
  maxSize: 'profiles.<name>.width / height',
  'encode.sharpen.fit': 'encode.sharpen.inside',
  'encode.quality': 'encode.formats.<format>.quality',
  'encode.effort': 'encode.formats.<format>.effort',
  'encode.mozjpeg': 'encode.formats.jpeg.mozjpeg',
  'encode.chromaSubsampling': 'encode.formats.jpeg.chromaSubsampling',
  'encode.flattenBackground': 'encode.flatten.background',
  // Moved out of the image config: queue timing is a task-queue option, and `worker.concurrency`
  // is the top-level `concurrency`.
  queue:
    'the task queue timing (e.g. new MongoTaskQueue({ model, timing: { leaseMs } }) or mongoParts(connection, { mediaModel, timing })); framework hosts define each queue in `queues` of src/config/resize.ts',
  worker:
    '`concurrency`, and runWorker({ sharp }) for Sharp tuning; framework hosts keep `worker` in src/config/resize.ts',
};

function hasSetting(value: unknown, path: string): boolean {
  for (const key of path.split('.')) {
    if (!isRecord(value) || !Object.hasOwn(value, key)) {
      return false;
    }
    value = value[key];
  }
  return true;
}

/** Validate the complete framework-resolved config before it is consumed. */
function validateRequiredResizeConfigFields(
  config: unknown,
): asserts config is ResizeConfig {
  if (!isRecord(config)) {
    return invalid('resize config must be an object', 'RESIZE_CONFIG_INVALID');
  }
  const root = config;
  for (const [path, replacement] of Object.entries(REMOVED_KEYS)) {
    if (hasSetting(root, path)) {
      invalid(
        `resize config: \`${path}\` is no longer supported — use \`${replacement}\``,
        'RESIZE_CONFIG_REMOVED_KEY',
      );
    }
  }
  // Options in code, not config keys. Framework merging keeps unknown keys, so one here would never
  // run, and nothing would say so.
  for (const option of ['engine', 'decoders']) {
    if (root[option] !== undefined) {
      invalid(
        `resize config: \`${option}\` is not a config key — pass it in code, as the \`${option}\` option: new Resizer({ ${option} }), createResizer(config, { ${option} }) or new FrameworkResizer({ ${option} })`,
        'RESIZE_CONFIG_INVALID',
      );
    }
  }
  const upload = root.upload;
  if (!isRecord(upload)) {
    return invalid(
      'resize config: upload must be an object',
      'RESIZE_CONFIG_UPLOAD_INVALID',
    );
  }
  if (!isPositiveSafeInteger(upload.maxBytes)) {
    invalid(
      'resize config: upload.maxBytes must be a positive safe integer',
      'RESIZE_CONFIG_UPLOAD_MAX_BYTES_INVALID',
    );
  }
  if (
    !Array.isArray(upload.formats) ||
    upload.formats.length === 0 ||
    upload.formats.some(
      (format) => typeof format !== 'string' || format.trim().length === 0,
    )
  ) {
    invalid(
      'resize config: upload.formats must contain non-empty format ids',
      'RESIZE_CONFIG_UPLOAD_FORMATS_INVALID',
    );
  }
  if (upload.verify !== 'none' && upload.verify !== 'decode') {
    invalid(
      "resize config: `upload.verify` must be 'none' or 'decode'",
      'RESIZE_CONFIG_INVALID',
    );
  }

  if (typeof root.animated !== 'boolean') {
    invalid('resize config: animated must be boolean', 'RESIZE_CONFIG_INVALID');
  }

  const encode = root.encode;
  if (!isRecord(encode) || !isRecord(encode.formats)) {
    return invalid(
      'resize config: encode.formats must be an object keyed by format id',
      'RESIZE_CONFIG_INVALID',
    );
  }
  if (Object.values(encode.formats).some((options) => !isRecord(options))) {
    invalid(
      'resize config: every encode.formats value must be an options object',
      'RESIZE_CONFIG_INVALID',
    );
  }
  const flatten = encode.flatten;
  const sharpen = encode.sharpen;
  if (
    !isRecord(flatten) ||
    !Array.isArray(flatten.formats) ||
    flatten.formats.some(
      (format) => typeof format !== 'string' || format.trim().length === 0,
    ) ||
    typeof flatten.background !== 'string' ||
    flatten.background.length === 0 ||
    (sharpen !== false &&
      (!isRecord(sharpen) ||
        typeof sharpen.cover !== 'boolean' ||
        typeof sharpen.inside !== 'boolean'))
  ) {
    invalid(
      'resize config: encode.flatten and encode.sharpen are invalid',
      'RESIZE_CONFIG_INVALID',
    );
  }

  const limits = root.limits;
  if (
    !isRecord(limits) ||
    !isPositiveSafeInteger(limits.inputPixels) ||
    !isPositiveSafeInteger(limits.sourcePixels) ||
    !isPositiveSafeInteger(limits.sourceBytes) ||
    !isPositiveSafeInteger(limits.resultDimension) ||
    !isPositiveSafeInteger(limits.animationFrames) ||
    !isPositiveSafeInteger(limits.processingTimeoutSeconds)
  ) {
    invalid(
      'resize config: all limits must be positive safe integers',
      'RESIZE_CONFIG_INVALID',
    );
  }
  const { previewMemoryBytes } = limits as Record<string, unknown>;
  if (
    previewMemoryBytes !== undefined &&
    !isPositiveSafeInteger(previewMemoryBytes)
  ) {
    invalid(
      'resize config: `limits.previewMemoryBytes` must be a positive safe integer when set',
      'RESIZE_CONFIG_INVALID',
    );
  }
  if (
    (limits as { processingTimeoutSeconds: number }).processingTimeoutSeconds >
    MAX_PROCESSING_TIMEOUT_SECONDS
  ) {
    invalid(
      `resize config: \`limits.processingTimeoutSeconds\` must be at most ${MAX_PROCESSING_TIMEOUT_SECONDS}, the longest Sharp accepts`,
      'RESIZE_CONFIG_INVALID',
    );
  }
  // A missing level is refused too: `undefined` would silently be Sharp's own default, 'warning'.
  if (!FAIL_ON_LEVELS.has((limits as Record<string, unknown>).failOn)) {
    invalid(
      "resize config: `limits.failOn` must be 'none', 'truncated', 'error' or 'warning'",
      'RESIZE_CONFIG_INVALID',
    );
  }

  if (!isPositiveSafeInteger(root.concurrency)) {
    invalid(
      'resize config: concurrency must be a positive safe integer',
      'RESIZE_CONFIG_INVALID',
    );
  }
  if (
    root.cleanupRetentionMs !== undefined &&
    (typeof root.cleanupRetentionMs !== 'number' ||
      !Number.isSafeInteger(root.cleanupRetentionMs) ||
      root.cleanupRetentionMs < 0 ||
      root.cleanupRetentionMs > 8.64e15 - Date.now())
  ) {
    invalid(
      'resize config: cleanupRetentionMs must be a non-negative integer within the Date range',
      'RESIZE_CONFIG_INVALID',
    );
  }
  if (root.cleanup !== undefined && typeof root.cleanup !== 'boolean') {
    invalid(
      'resize config: `cleanup` must be true or false',
      'RESIZE_CONFIG_INVALID',
    );
  }
}

/**
 * Validate queue timing (a task queue's timing, and each `queues` entry of a framework host).
 */
export function validateQueueTiming(
  queue: unknown,
): asserts queue is QueueTimingOptions {
  if (!isRecord(queue)) {
    return invalid(
      'resize queue options must be an object',
      'RESIZE_CONFIG_QUEUE_INVALID',
    );
  }
  if (!isPositiveSafeInteger(queue.leaseMs)) {
    invalid(
      'resize queue options: leaseMs must be a positive safe integer',
      'RESIZE_CONFIG_QUEUE_LEASE_INVALID',
    );
  }
  // What reaches a timer: the heartbeat runs at leaseMs / 2, and a stricter lease limit than that
  // costs nobody anything. retryBackoffMs, gateTtlMs and cooldownMs only become dates and lock
  // expiries, so they have no such limit.
  if (overTimerLimit(queue.leaseMs)) {
    invalid(
      `resize queue options: leaseMs must be at most ${MAX_TIMER_MS}, the longest a timer can wait`,
      'RESIZE_CONFIG_QUEUE_LEASE_INVALID',
    );
  }
  const retryBackoffMs = queue.retryBackoffMs;
  if (
    !isRecord(retryBackoffMs) ||
    !isPositiveSafeInteger(retryBackoffMs.base) ||
    !isPositiveSafeInteger(retryBackoffMs.max) ||
    !isPositiveSafeInteger(queue.maxAttempts) ||
    !isPositiveSafeInteger(queue.idlePollMs) ||
    !isPositiveSafeInteger(queue.taskTimeoutMs)
  ) {
    invalid(
      'resize queue options: retryBackoffMs, maxAttempts, idlePollMs and taskTimeoutMs must be positive safe integers',
      'RESIZE_CONFIG_QUEUE_INVALID',
    );
  }
  for (const key of ['idlePollMs', 'taskTimeoutMs'] as const) {
    if (overTimerLimit(queue[key])) {
      invalid(
        `resize queue options: ${key} must be at most ${MAX_TIMER_MS}, the longest a timer can wait`,
        'RESIZE_CONFIG_QUEUE_INVALID',
      );
    }
  }
  for (const key of ['operationTimeoutMs', 'enqueueTimeoutMs'] as const) {
    const value = queue[key];
    if (
      value !== undefined &&
      (!isPositiveSafeInteger(value) || overTimerLimit(value))
    ) {
      invalid(
        `resize queue options: ${key} must be a positive integer at most ${MAX_TIMER_MS}`,
        'RESIZE_CONFIG_QUEUE_INVALID',
      );
    }
  }
}

/** Validate a complete resize config. Pure: reads no framework state. */
export function validateResizeConfig(config: unknown): ResizeConfig {
  validateRequiredResizeConfigFields(config);
  return config;
}

// Only snapshots produced here are reused. Caller-owned objects remain mutable and are never
// cached: a framework config may replace a section after a failed initialization.
const imageSnapshots = new WeakSet<object>();

/** Default, validate and detach image settings once, before compiling or rendering profiles. */
export function resolveImageConfig(config: unknown): ResizeConfig {
  if (isRecord(config) && imageSnapshots.has(config)) {
    return config as unknown as ResizeConfig;
  }
  const checked = validateResizeConfig(mergeImageConfig(config));
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (
      !Array.isArray(value) &&
      prototype !== Object.prototype &&
      prototype !== null
    ) {
      throw new TypeError(
        'image settings must contain only plain objects and arrays',
      );
    }
    Object.freeze(value);
    for (const child of Object.values(value)) {
      freeze(child);
    }
  };
  try {
    const snapshot = structuredClone(checked);
    freeze(snapshot);
    imageSnapshots.add(snapshot);
    return snapshot;
  } catch (cause) {
    throw new ResizeConfigError('resize: profile settings must be plain data', {
      code: 'RESIZE_CONFIG_INVALID',
      cause,
    });
  }
}
