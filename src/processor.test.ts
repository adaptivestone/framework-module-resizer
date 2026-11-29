// Processor tests: queued tasks, eager generate and the worker that runs them. Real sharp on tiny
// in-memory fixtures generated with sharp itself; fakes for storage, media, locks and task queues.
// Fresh Resizer + fake ambient app per test (node:test = per-file process isolation).
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, mock, test } from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import sharp from 'sharp';
import { Catalog } from './catalog.ts';
import {
  type DecodeBox,
  type Raster,
  type RenderOptions,
  SourceDecoder,
  type SourceInfo,
} from './contracts/decoder.ts';
import type { EngineCallOptions, ImageEngine } from './contracts/engine.ts';
import type { LockStore } from './contracts/locks.ts';
import type { MediaStore } from './contracts/media.ts';
import type {
  BeforeStep,
  Pipeline,
  VariantStep,
} from './contracts/pipeline.ts';
import type { ResizeStorage } from './contracts/storage.ts';
import type { LeasedTask, NewTask } from './contracts/taskQueue.ts';
import { createDecoderSet, type DecoderSet } from './decoderSet.ts';
import { SharpDecoder } from './decoders/sharp.ts';
import { SvgDecoder } from './decoders/svg.ts';
import { LocalFsStorage } from './drivers/fs.ts';
import { SharpEngine } from './engines/sharp.ts';
import { rasterToSharp, sharpToRaster } from './engines/sharpRaster.ts';
import {
  ResizeConfigError,
  ResizeError,
  ResizeGenerateError,
  ResizeMediaError,
  ResizeNoOriginalError,
  ResizeSetupError,
  ResizeStorageError,
} from './errors.ts';
import ResizeWorker from './framework/ResizeWorkerCommand.ts';
import { FrameworkResizer } from './framework/resizer.ts';
import { runResizeWorker } from './framework/worker.ts';
import { HookBus } from './hooks.ts';
import { getSizeKey, toMissingPreview } from './images.ts';
import { PipelineRegistry } from './pipelines.ts';
import { Processor, type ProcessorDeps } from './processor.ts';
import { processorOf, Resizer, resetResizerForTests } from './resizer.ts';
import { encodeSignature, previewOrigin } from './signatures.ts';
import {
  docMedia,
  fakeMedia,
  MemoryTaskQueue,
  memoryLocks,
  observedQueue,
  PlainTaskQueue,
  recordingMetrics,
  refKey,
} from './testHelpers/fakes.ts';
import { stampFresh } from './testHelpers/fresh.ts';
import { fakePdf, TestPdfDecoder } from './testHelpers/pdfDecoder.ts';
import {
  makeImageConfig,
  makeResizeConfig,
} from './testHelpers/resizeConfig.ts';
import type {
  DeepPartial,
  MediaLike,
  MissingPreview,
  Original,
  Preview,
  ResizeConfig,
  ResizeLimits,
  ResizeLogger,
  SizeInput,
} from './types.d.ts';
import { Uploader } from './uploader.ts';
import { processTask, runWorker } from './worker.ts';

// ---------------------------------------------------------------------------
// Fixtures — built ONCE with sharp. redPng (opaque), alphaPng (fully transparent),
// orientedJpeg (64×48 stored, EXIF orientation 6 → DISPLAY 48×64). EXIF orientation can
// only be written on jpeg, so orientation cases use jpeg fixtures.
// ---------------------------------------------------------------------------

const redPng = await sharp({
  create: {
    width: 64,
    height: 48,
    channels: 3,
    background: { r: 255, g: 0, b: 0 },
  },
})
  .png()
  .toBuffer();

const alphaPng = await sharp({
  create: {
    width: 40,
    height: 30,
    channels: 4,
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  },
})
  .png()
  .toBuffer();

const smallSvg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>',
);

const orientedJpeg = await sharp({
  create: {
    width: 64,
    height: 48,
    channels: 3,
    background: { r: 0, g: 128, b: 255 },
  },
})
  .jpeg()
  .withMetadata({ orientation: 6 })
  .toBuffer();

/** Raw RGB frames of one solid colour each, stacked vertically (sharp's animation layout). */
function solidFrames(colours: number[][], width: number, height: number) {
  return Buffer.concat(
    colours.map((colour) => {
      const frame = Buffer.alloc(width * height * 3);
      for (let i = 0; i < width * height; i++) {
        frame.set(colour, i * 3);
      }
      return frame;
    }),
  );
}

const RGB = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
];

// Three 20×20 frames: red, green, blue.
const animatedGif = await sharp(solidFrames(RGB, 20, 20), {
  raw: { width: 20, height: 60, channels: 3, pageHeight: 20 },
})
  .gif({ delay: [100, 100, 100] })
  .toBuffer();

// Three 20×10 frames with EXIF orientation 6 → displayed 10×20.
const orientedAnimatedWebp = await sharp(solidFrames(RGB, 20, 10), {
  raw: { width: 20, height: 30, channels: 3, pageHeight: 10 },
})
  .webp({ delay: [100, 100, 100] })
  .withMetadata({ orientation: 6 })
  .toBuffer();

const tallPng = await sharp({
  create: { width: 1, height: 100, channels: 3, background: '#808080' },
})
  .png()
  .toBuffer();

const widePng = await sharp({
  create: { width: 100, height: 1, channels: 3, background: '#808080' },
})
  .png()
  .toBuffer();

// A 1×5000 SVG: at the density a 300×300 cover needs, its long side would exceed librsvg's
// 32767-pixel limit.
const tallSvg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="5000"><rect width="1" height="5000" fill="red"/></svg>',
);

// Six turbulence-filtered rects: librsvg needs more than 10 s for this 488-byte SVG, inside one
// native call that sharp's `.timeout()` cannot interrupt.
const heavySvg = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><filter id="f" x="0" y="0" width="1" height="1"><feTurbulence baseFrequency="0.02" numOctaves="10"/></filter>${'<rect width="100%" height="100%" filter="url(#f)"/>'.repeat(6)}</svg>`,
);

// Larger than the boxes the fractional-size and cap tests request, so they still crop.
const bigPng = await sharp({
  create: { width: 400, height: 300, channels: 3, background: '#3366cc' },
})
  .png()
  .toBuffer();

// 100×80 photo-like JPEG carrying EXIF, including a GPS position.
const exifJpeg = await sharp(texture(100, 80), {
  raw: { width: 100, height: 80, channels: 3 },
})
  .jpeg({ quality: 90 })
  .withExif({
    IFD0: { Artist: 'Someone', Copyright: 'Someone' },
    IFD3: {
      GPSLatitudeRef: 'N',
      GPSLatitude: '51/1 30/1 0/1',
      GPSLongitudeRef: 'W',
      GPSLongitude: '0/1 7/1 0/1',
    },
  })
  .toBuffer();

// Photo-like texture (smooth waves plus fine noise), so re-encoding loss is measurable.
function texture(width: number, height: number): Buffer {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const v =
        128 +
        50 * Math.sin(x / 7) * Math.cos(y / 11) +
        30 * Math.sin((x + y) / 3.3) +
        ((((x * 73856093) ^ (y * 19349663)) >>> 0) % 21) -
        10;
      raw[i] = Math.max(0, Math.min(255, v));
      raw[i + 1] = Math.max(0, Math.min(255, 255 - v * 0.8));
      raw[i + 2] = Math.max(0, Math.min(255, v * 0.5 + 60));
    }
  }
  return raw;
}

// Identical stored pixels (300×200); only the EXIF orientation tag differs.
const texturedJpeg = (orientation: number) =>
  sharp(texture(300, 200), { raw: { width: 300, height: 200, channels: 3 } })
    .jpeg({ quality: 95 })
    .withMetadata({ orientation })
    .toBuffer();

/** Peak signal-to-noise ratio of two same-size images (Infinity when identical). */
async function psnr(a: Buffer, b: Buffer): Promise<number> {
  const x = await sharp(a).removeAlpha().raw().toBuffer();
  const y = await sharp(b).removeAlpha().raw().toBuffer();
  assert.equal(x.length, y.length);
  let squared = 0;
  for (let i = 0; i < x.length; i++) {
    squared += (x[i] - y[i]) ** 2;
  }
  return squared === 0
    ? Number.POSITIVE_INFINITY
    : 10 * Math.log10((255 * 255 * x.length) / squared);
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function installApp(configOverride: Record<string, unknown> = {}): {
  logs: { info: unknown[][]; warn: unknown[][]; error: unknown[][] };
  getModelCalls: () => number;
} {
  let modelCalls = 0;
  const logs = {
    info: [] as unknown[][],
    warn: [] as unknown[][],
    error: [] as unknown[][],
  };
  setAppInstance({
    getConfig: () => makeResizeConfig(configOverride),
    getModel: () => {
      modelCalls += 1;
      return {};
    },
    logger: {
      info(...a: unknown[]) {
        logs.info.push(a);
      },
      warn(...a: unknown[]) {
        logs.warn.push(a);
      },
      error(...a: unknown[]) {
        logs.error.push(a);
      },
    },
  } as never);
  return { logs, getModelCalls: () => modelCalls };
}

type Upload = {
  key: string;
  body: Buffer;
  contentType: string;
  visibility: string;
};

function makeStorage(
  fixture: Buffer,
  onUpload?: () => void,
): { storage: ResizeStorage; uploads: Upload[] } {
  const uploads: Upload[] = [];
  const storage: ResizeStorage = {
    download: async () => fixture,
    upload: async ({ key, body, contentType, visibility }) => {
      uploads.push({ key, body: Buffer.from(body), contentType, visibility });
      onUpload?.();
      return { bucket: 'previews', key };
    },
    publicUrl: (ref) => `https://cdn/${refKey(ref)}`,
  };
  return { storage, uploads };
}

// A media store that loads `media` and records every appendPreviews call; it reports every
// preview it was given as stored.
function makeMediaStore(media: MediaLike | null): {
  mediaStore: MediaStore;
  appendCalls: Array<{
    mediaId: string;
    previews: Preview[];
    backfillDims?: { width: number; height: number };
  }>;
} {
  const appendCalls: Array<{
    mediaId: string;
    previews: Preview[];
    backfillDims?: { width: number; height: number };
  }> = [];
  const mediaStore = fakeMedia({
    load: async () => media,
    appendPreviews: async (mediaId, previews, backfillDims) => {
      appendCalls.push({ mediaId, previews, backfillDims });
      return previews;
    },
  });
  return { mediaStore, appendCalls };
}

type LockCall = { key: string; owner: string };

// A recording lock store: every acquire and release with its key and owner.
function makeLocks(): {
  locks: LockStore;
  acquired: LockCall[];
  released: LockCall[];
} {
  const acquired: LockCall[] = [];
  const released: LockCall[] = [];
  const locks: LockStore = {
    acquire: async (key, owner) => {
      acquired.push({ key, owner });
      return true;
    },
    extend: async () => true,
    release: async (key, owner) => {
      released.push({ key, owner });
      return true;
    },
  };
  return { locks, acquired, released };
}

function mediaDoc(
  over: {
    original?: Partial<Original>;
    previews?: Preview[];
    id?: string;
  } = {},
): MediaLike {
  return {
    id: over.id ?? 'm1',
    original: {
      storageRef: { key: 'uploads/orig' },
      ...(over.original ?? {}),
    } as Original,
    previews: over.previews ?? [],
  };
}

const task = (over: Partial<LeasedTask> = {}): LeasedTask => ({
  taskId: 't1',
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'default',
  previews: [],
  attempts: 1,
  ...over,
});

const variant = (over: Partial<MissingPreview> = {}): MissingPreview => ({
  sizeKey: '20x20',
  format: 'jpeg',
  requestedWidth: 20,
  requestedHeight: 20,
  ...over,
});

const fitVariant: MissingPreview = {
  sizeKey: 'fit',
  format: 'jpeg',
  fit: true,
};

afterEach(() => {
  resetResizerForTests();
  resetAppInstance();
  mock.restoreAll();
});

/** Count SVG render processes (svgRaster spawns one node child per render). */
function countRenders(): () => number {
  const spawn = mock.method(childProcess, 'spawn');
  return () => spawn.mock.callCount();
}

// ---------------------------------------------------------------------------
// A Processor built from its parts: no Resizer, no framework app.
// ---------------------------------------------------------------------------

const silent: ResizeLogger = { info() {}, warn() {}, error() {} };

/**
 * A Processor on a jpeg-only config (with `config` overrides) whose media store loads mediaDoc(),
 * on the given decoders (default: the built-in ones) and logger.
 */
function processorDeps(
  opts: {
    config?: DeepPartial<ResizeConfig>;
    decoders?: DecoderSet;
    logger?: ResizeLogger;
  } = {},
): ProcessorDeps {
  const config = makeImageConfig({ formats: ['jpeg'], ...opts.config });
  return {
    catalog: new Catalog({ config }),
    media: fakeMedia({ load: async () => mediaDoc() }),
    storage: makeStorage(redPng).storage,
    decoders: opts.decoders ?? createDecoderSet(),
    engine: new SharpEngine(),
    pipelines: new PipelineRegistry(),
    hooks: new HookBus({ logger: silent }),
    config,
    logger: opts.logger ?? silent,
    name: 'default',
  };
}

/** A logger that records every call. */
function recordingLogger(): {
  logger: ResizeLogger;
  logs: { info: unknown[][]; warn: unknown[][]; error: unknown[][] };
} {
  const logs = {
    info: [] as unknown[][],
    warn: [] as unknown[][],
    error: [] as unknown[][],
  };
  const logger: ResizeLogger = {
    info: (...a: unknown[]) => {
      logs.info.push(a);
    },
    warn: (...a: unknown[]) => {
      logs.warn.push(a);
    },
    error: (...a: unknown[]) => {
      logs.error.push(a);
    },
  };
  return { logger, logs };
}

/**
 * A decoder that wraps a real one: it lists the same formats, records each render box, and can
 * be told to reject or to return a given raster instead of rendering.
 */
class RecordingDecoder extends SourceDecoder {
  readonly formats: readonly string[];
  readonly renders: DecodeBox[] = [];
  inspects = 0;
  rejectWith: unknown;
  returns: Raster | undefined;
  readonly #inner: SourceDecoder;

  constructor(inner: SourceDecoder) {
    super();
    this.#inner = inner;
    this.formats = inner.formats;
  }

  inspect(bytes: Buffer, limits: ResizeLimits): Promise<SourceInfo> {
    this.inspects += 1;
    return this.#inner.inspect(bytes, limits);
  }

  async render(
    bytes: Buffer,
    box: DecodeBox,
    opts: RenderOptions,
  ): Promise<Raster> {
    this.renders.push(box);
    if (this.rejectWith !== undefined) {
      throw this.rejectWith;
    }
    return this.returns ?? this.#inner.render(bytes, box, opts);
  }
}

describe('Processor', () => {
  test('a Processor renders a queued task with no lock store', async () => {
    const { storage, uploads } = makeStorage(redPng);
    const deps = processorDeps();
    deps.storage = storage;
    await new Processor(deps).processTask(task({ previews: [variant()] }));
    assert.equal(uploads.length, 1);
  });

  test('two workers rendering one task at once leave one row per identity, and both succeed', async () => {
    // An expired lease can hand one task to a second worker while the first still renders it.
    const rows = new Map<string, Preview[]>();
    const { storage, uploads } = makeStorage(redPng);
    const warnings: unknown[][] = [];
    const deps = processorDeps();
    deps.storage = storage;
    deps.media = fakeMedia({
      load: async () => ({ ...mediaDoc(), previews: rows.get('m1') ?? [] }),
      previews: rows,
    });
    deps.logger = {
      ...silent,
      warn: (...a: unknown[]) => {
        warnings.push(a);
      },
    };
    const processor = new Processor(deps);
    await Promise.all([
      processor.processTask(task({ previews: [variant()] })),
      processor.processTask(task({ previews: [variant()] })),
    ]);
    assert.equal(uploads.length, 2, 'both workers rendered the variant');
    assert.equal(rows.get('m1')?.length, 1);
    assert.ok(
      warnings.some((a) =>
        /already stored by another worker/.test(String(a[0])),
      ),
    );
  });

  test('lockKeys exports only gateKey', async () => {
    assert.deepEqual(Object.keys(await import('./lockKeys.ts')), ['gateKey']);
  });

  test('notify maps task events to their observers with ctx {}', async () => {
    const deps = processorDeps();
    const seen: unknown[][] = [];
    deps.hooks.add('afterTaskComplete', (...args) => {
      seen.push(['afterTaskComplete', ...args]);
    });
    deps.hooks.add('onTaskFailed', (...args) => {
      seen.push(['onTaskFailed', ...args]);
    });
    deps.hooks.add('onTaskDeadLettered', (...args) => {
      seen.push(['onTaskDeadLettered', ...args]);
    });
    const processor = new Processor(deps);
    const err = new Error('boom');
    await processor.notify('completed', task());
    await processor.notify('failed', task(), err);
    await processor.notify('deadLettered', task(), err);
    assert.deepEqual(seen, [
      ['afterTaskComplete', task(), {}],
      ['onTaskFailed', task(), err, {}],
      ['onTaskDeadLettered', task(), err, {}],
    ]);
  });

  test('processorOf() is RESIZE_NOT_READY until ready(); the Resizer has no public processor', async () => {
    const r = new Resizer({
      logger: silent,
      storage: makeStorage(redPng).storage,
      media: fakeMedia(),
    });
    assert.throws(
      () => processorOf(r),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_NOT_READY' &&
        err.message.includes('processor'),
    );
    await r.ready();
    assert.ok(processorOf(r) instanceof Processor);
    assert.equal(processorOf(r), processorOf(r));
    assert.equal('processor' in r, false);
  });
});

// ---------------------------------------------------------------------------
// The source goes through the decoder port: decoded once per task, at the largest box needed
// ---------------------------------------------------------------------------

// 600×400, so the previews below need less than the whole source.
const png600 = await sharp({
  create: { width: 600, height: 400, channels: 3, background: '#3366cc' },
})
  .png()
  .toBuffer();

const plainJpeg = await sharp({
  create: { width: 40, height: 30, channels: 3, background: '#808080' },
})
  .jpeg()
  .toBuffer();

// Three 20×20 frames with their own delays and a loop count.
const timedGif = await sharp(solidFrames(RGB, 20, 20), {
  raw: { width: 20, height: 60, channels: 3, pageHeight: 20 },
})
  .gif({ delay: [100, 200, 300], loop: 3 })
  .toBuffer();

// Noise, so a cut falls inside image data. A cut JPEG passes inspect and fails at render; a cut GIF
// fails at inspect.
const noise = () =>
  sharp({
    create: {
      width: 400,
      height: 300,
      channels: 3,
      background: '#808080',
      noise: { type: 'gaussian', mean: 128, sigma: 60 },
    },
  });
const fullJpeg = await noise().jpeg().toBuffer();
const fullGif = await noise().gif().toBuffer();
const firstHalf = (bytes: Buffer) =>
  bytes.subarray(0, Math.floor(bytes.length / 2));
const cutJpeg = firstHalf(fullJpeg);
const cutGif = firstHalf(fullGif);

describe('decoding the source', () => {
  /** Deps whose storage serves `fixture` and records uploads, and whose media store records appends. */
  function decodeDeps(
    fixture: Buffer,
    opts: Parameters<typeof processorDeps>[0] & {
      original?: Partial<Original>;
      pipeline?: Pipeline;
    } = {},
  ) {
    const deps = processorDeps(opts);
    const { storage, uploads } = makeStorage(fixture);
    const { mediaStore, appendCalls } = makeMediaStore(
      mediaDoc({ original: opts.original }),
    );
    deps.storage = storage;
    deps.media = mediaStore;
    if (opts.pipeline) {
      deps.pipelines = new PipelineRegistry({ default: opts.pipeline });
    }
    return {
      deps,
      uploads,
      appendCalls,
      media: () => mediaDoc({ original: opts.original }),
    };
  }

  test('every download asks for limits.sourceBytes', async () => {
    const seen: unknown[] = [];
    const { deps, media } = decodeDeps(redPng);
    deps.storage.download = async (_ref, opts) => {
      seen.push(opts);
      return redPng;
    };
    await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 10 }],
    });
    assert.deepEqual(seen, [{ maxBytes: 268435456 }]);
  });

  test('a driver that ignores maxBytes is caught by the core before any decode', async () => {
    const recording = new RecordingDecoder(new SharpDecoder());
    const { deps, uploads, media } = decodeDeps(Buffer.alloc(11), {
      config: { limits: { sourceBytes: 10 } },
      decoders: createDecoderSet([recording]),
    });
    await assert.rejects(
      new Processor(deps).generate({ media: media(), sizes: [{ width: 10 }] }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeMediaError);
        assert.equal(err.code, 'RESIZE_SOURCE_TOO_LARGE');
        assert.equal(err.retryable, false);
        assert.equal(err.mediaId, 'm1');
        assert.match(err.message, /limits\.sourceBytes \(10\)/);
        return true;
      },
    );
    assert.equal(recording.inspects, 0);
    assert.equal(uploads.length, 0);
  });

  test('a source of exactly limits.sourceBytes renders', async () => {
    const { deps, uploads, media } = decodeDeps(redPng, {
      config: { limits: { sourceBytes: redPng.length } },
    });
    const { created, failed } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 10 }],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 1);
    assert.equal(uploads.length, 1);
  });

  test('a refused Uint8Array is not copied', async () => {
    // A Proxy hides a typed array's bytes from native code, so any copy of them (Buffer.from,
    // new Uint8Array, Buffer.copyBytesFrom) has to come through this trap. A refusal needs only
    // byteLength; `then` is the promise that delivers the array.
    const read = new Set<string | symbol>();
    const body = new Proxy(new Uint8Array(11), {
      get(target, key) {
        read.add(key);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const { deps, media } = decodeDeps(redPng, {
      config: { limits: { sourceBytes: 10 } },
    });
    deps.storage.download = async () => body;
    await assert.rejects(
      new Processor(deps).generate({ media: media(), sizes: [{ width: 10 }] }),
      { code: 'RESIZE_SOURCE_TOO_LARGE' },
    );
    read.delete('then');
    assert.deepEqual([...read], ['byteLength']);
  });

  test('a Uint8Array from a driver within the limit renders', async () => {
    const { deps, uploads, media } = decodeDeps(redPng, {
      config: { limits: { sourceBytes: redPng.length } },
    });
    deps.storage.download = async () => new Uint8Array(redPng);
    const { failed } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 10 }],
    });
    assert.equal(failed, 0);
    assert.equal(uploads.length, 1);
  });

  test('an ArrayBuffer from a driver renders', async () => {
    const { deps, uploads, media } = decodeDeps(redPng);
    deps.storage.download = async () =>
      redPng.buffer.slice(
        redPng.byteOffset,
        redPng.byteOffset + redPng.byteLength,
      ) as never;
    const { failed } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 10 }],
    });
    assert.equal(failed, 0);
    assert.equal(uploads.length, 1);
  });

  test('a driver that resolves with something other than bytes is RESIZE_STORAGE_DOWNLOAD_INVALID, from generate() and on a task', async () => {
    for (const value of [
      undefined,
      null,
      'text',
      {},
      5,
      Readable.from([redPng]),
      new DataView(new ArrayBuffer(1)),
      new Uint16Array(1),
    ]) {
      const { deps, media } = decodeDeps(redPng);
      deps.storage.download = async () => value as never;
      const named = (err: unknown) => {
        assert.ok(err instanceof ResizeSetupError);
        assert.equal(err.code, 'RESIZE_STORAGE_DOWNLOAD_INVALID');
        assert.equal(err.retryable, true);
        assert.match(err.message, /storage\.download\(\)/);
        assert.match(err.message, /m1/);
        return true;
      };
      await assert.rejects(
        new Processor(deps).generate({
          media: media(),
          sizes: [{ width: 10 }],
        }),
        named,
      );
      await assert.rejects(
        new Processor(deps).processTask(task({ previews: [variant()] })),
        named,
      );
    }
  });

  test('a worker and an adoption accept exactly the same shapes from a driver', async () => {
    const outcome = async (value: unknown) => {
      const { deps, media } = decodeDeps(redPng);
      deps.storage.download = async () => value as never;
      const rendered = await new Processor(deps)
        .generate({ media: media(), sizes: [{ width: 10 }] })
        .then(
          () => true,
          (err: { code?: string }) =>
            err.code === 'RESIZE_STORAGE_DOWNLOAD_INVALID'
              ? false
              : Promise.reject(err),
        );
      const adopted = await new Uploader({
        storage: deps.storage,
        decoders: createDecoderSet(),
        config: makeImageConfig(),
      })
        .adopt({ storageRef: { key: 'k' } })
        .then(
          () => true,
          (err: { code?: string }) =>
            err.code === 'RESIZE_ORIGINAL_DOWNLOAD_FAILED'
              ? false
              : Promise.reject(err),
        );
      return [rendered, adopted];
    };
    const arrayBuffer = redPng.buffer.slice(
      redPng.byteOffset,
      redPng.byteOffset + redPng.byteLength,
    );
    for (const accepted of [redPng, new Uint8Array(redPng), arrayBuffer]) {
      assert.deepEqual(await outcome(accepted), [true, true]);
    }
    for (const refused of [
      undefined,
      null,
      'text',
      {},
      5,
      new DataView(arrayBuffer),
      new Uint16Array(1),
    ]) {
      assert.deepEqual(await outcome(refused), [false, false]);
    }
  });

  test("a driver's refusal names the media, as the core's does", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'resize-source-bytes-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'big.jpg'), Buffer.alloc(11));
    const { deps, uploads, media } = decodeDeps(redPng, {
      config: { limits: { sourceBytes: 10 } },
      original: { storageRef: { path: 'big.jpg', visibility: 'public' } },
    });
    deps.storage = new LocalFsStorage({
      rootDir: dir,
      publicBaseUrl: '/media',
    });
    await assert.rejects(
      new Processor(deps).generate({ media: media(), sizes: [{ width: 10 }] }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeMediaError);
        assert.equal(err.code, 'RESIZE_SOURCE_TOO_LARGE');
        assert.equal(err.retryable, false);
        assert.equal(err.mediaId, 'm1');
        assert.match(err.message, /limits\.sourceBytes/);
        assert.match(err.message, /media m1/);
        assert.doesNotMatch(err.message, /big\.jpg/);
        return true;
      },
    );
    assert.equal(uploads.length, 0);
  });

  test('the source is decoded once per task, at the largest box the previews need', async () => {
    const recording = new RecordingDecoder(new SharpDecoder());
    const { deps, uploads, media } = decodeDeps(png600, {
      config: { maxSize: { width: 300, height: 200 } },
      decoders: createDecoderSet([recording]),
      original: { format: 'png' },
    });
    const { created, failed } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ fit: true }, { width: 100, height: 100 }, { width: 50 }],
      formats: ['jpeg', 'webp'],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 6);
    assert.deepEqual(recording.renders, [{ width: 300, height: 200 }]);
    assert.equal(uploads.length, 6);
  });

  test('a decoder whose render rejects fails the task before any upload, with its code, retryable and media id', async () => {
    const recording = new RecordingDecoder(new SharpDecoder());
    recording.rejectWith = new ResizeMediaError('test: render refused', {
      code: 'TEST_RENDER',
      retryable: false,
    });
    const { deps, uploads, appendCalls, media } = decodeDeps(redPng, {
      decoders: createDecoderSet([recording]),
    });
    const isRenderError = (err: unknown) => {
      assert.ok(ResizeError.isResizeError(err));
      assert.equal(err.code, 'TEST_RENDER');
      assert.equal(err.retryable, false);
      assert.equal((err as ResizeMediaError).mediaId, 'm1');
      assert.match(err.message, /test: render refused \(media m1\)/);
      return true;
    };
    const processor = new Processor(deps);
    await assert.rejects(
      processor.processTask(task({ previews: [variant()] })),
      isRenderError,
    );
    await assert.rejects(
      processor.generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      isRenderError,
    );
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  describe('a damaged source', () => {
    test('a damaged source fails with RESIZE_SOURCE_DAMAGED, not retryable, naming the media', async () => {
      const { deps, uploads, media } = decodeDeps(cutJpeg, {
        original: { format: 'jpeg', size: cutJpeg.length },
      });
      const isDamaged = (err: ResizeMediaError) => {
        assert.ok(err instanceof ResizeMediaError);
        assert.equal(err.code, 'RESIZE_SOURCE_DAMAGED', err.message);
        assert.equal(err.retryable, false);
        assert.equal(err.mediaId, 'm1');
        assert.match(err.message, /limits\.failOn 'error'.*\(media m1\)/);
        return true;
      };
      const processor = new Processor(deps);
      await assert.rejects(
        processor.processTask(task({ previews: [variant()] })),
        isDamaged,
      );
      await assert.rejects(
        processor.generate({
          media: media(),
          sizes: [{ width: 20, height: 20 }],
        }),
        isDamaged,
      );
      assert.equal(uploads.length, 0);
    });

    for (const [site, bytes, format, whole] of [
      ['render', cutJpeg, 'jpeg', fullJpeg],
      ['inspect', cutGif, 'gif', fullGif],
    ] as const) {
      test(`a short download stays retryable (it fails at ${site})`, async () => {
        const { deps, uploads } = decodeDeps(bytes, {
          original: { format, size: whole.length },
        });
        await assert.rejects(
          new Processor(deps).processTask(task({ previews: [variant()] })),
          (err: ResizeMediaError) => {
            assert.ok(err instanceof ResizeMediaError);
            assert.equal(err.code, 'RESIZE_SOURCE_DECODE_FAILED', err.message);
            assert.equal(err.retryable, true);
            assert.equal(err.mediaId, 'm1');
            assert.match(
              err.message,
              /downloaded \d+ bytes, the upload stored \d+/,
            );
            assert.equal(
              (err.cause as ResizeError).code,
              'RESIZE_SOURCE_DAMAGED',
            );
            return true;
          },
        );
        assert.equal(uploads.length, 0);
      });

      test(`without a size, a damaged source is still damaged (it fails at ${site})`, async () => {
        const { deps } = decodeDeps(bytes, { original: { format } });
        await assert.rejects(
          new Processor(deps).processTask(task({ previews: [variant()] })),
          { code: 'RESIZE_SOURCE_DAMAGED', retryable: false },
        );
      });
    }

    test('an engine failure with no detail stays retryable: it is no evidence of damage', async () => {
      const magic = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const { deps, uploads } = decodeDeps(magic, {
        original: { format: 'png', size: magic.length },
      });
      await assert.rejects(
        new Processor(deps).processTask(task({ previews: [variant()] })),
        (err: ResizeMediaError) => {
          assert.ok(err instanceof ResizeMediaError);
          assert.equal(err.code, 'RESIZE_SOURCE_DECODE_FAILED', err.message);
          assert.equal(err.retryable, true);
          assert.equal(err.mediaId, 'm1');
          assert.match(err.message, /the engine gave no detail/);
          assert.ok(err.cause instanceof Error);
          return true;
        },
      );
      assert.equal(uploads.length, 0);
    });

    test('a failure at render on a format no decoder lists stays retryable', async () => {
      const { deps, uploads } = decodeDeps(cutJpeg, {
        original: { format: 'pdf' },
      });
      await assert.rejects(
        new Processor(deps).processTask(task({ previews: [variant()] })),
        (err: ResizeMediaError) => {
          assert.ok(err instanceof ResizeMediaError);
          assert.equal(err.code, 'RESIZE_SOURCE_DECODE_FAILED', err.message);
          assert.equal(err.retryable, true);
          assert.equal(err.mediaId, 'm1');
          assert.match(
            err.message,
            /no decoder in this process lists its stored format 'pdf'/,
          );
          assert.equal(
            (err.cause as ResizeError).code,
            'RESIZE_SOURCE_DAMAGED',
          );
          return true;
        },
      );
      assert.equal(uploads.length, 0);
    });

    test('original.size never reaches the signature', async () => {
      const originOf = async (original: Partial<Original>) => {
        const { deps } = decodeDeps(redPng, { original });
        const { created } = await new Processor(deps).generate({
          media: mediaDoc({ original }),
          sizes: [{ width: 20, height: 20 }],
          formats: ['webp'],
          persist: false,
        });
        assert.equal(created.length, 1);
        return created[0].origin;
      };
      const without = await originOf({ format: 'png' });
      assert.equal(typeof without, 'string');
      assert.equal(
        await originOf({ format: 'png', size: redPng.length }),
        without,
      );
    });
  });

  test('a source Sharp cannot decode fails with RESIZE_SOURCE_DECODE_FAILED, retryable, with the media id and the cause', async () => {
    const { deps, uploads, media } = decodeDeps(Buffer.from('not an image'), {
      original: { format: 'jpeg' },
    });
    const isDecodeFailure = (err: unknown) => {
      assert.ok(err instanceof ResizeMediaError);
      assert.equal(err.code, 'RESIZE_SOURCE_DECODE_FAILED');
      assert.equal(err.retryable, true);
      assert.equal(err.mediaId, 'm1');
      assert.ok(err.cause instanceof Error);
      assert.match(
        err.message,
        /^resize: decoding the source failed for media m1: /,
      );
      return true;
    };
    const processor = new Processor(deps);
    await assert.rejects(
      processor.processTask(task({ previews: [variant()] })),
      isDecodeFailure,
    );
    await assert.rejects(
      processor.generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      isDecodeFailure,
    );
    assert.equal(uploads.length, 0);
  });

  test('a stored png original holding SVG markup is rendered by the SVG decoder in its child process', async () => {
    const recordingSharp = new RecordingDecoder(new SharpDecoder());
    const recordingSvg = new RecordingDecoder(new SvgDecoder());
    const { logger, logs } = recordingLogger();
    const renders = countRenders();
    const { deps, uploads } = decodeDeps(smallSvg, {
      decoders: createDecoderSet([recordingSharp, recordingSvg]),
      logger,
      original: { format: 'png' },
    });
    await new Processor(deps).processTask(
      task({ previews: [variant(), fitVariant] }),
    );
    assert.equal(recordingSharp.renders.length, 0);
    assert.equal(recordingSvg.renders.length, 1);
    assert.equal(renders(), 1);
    assert.equal(uploads.length, 2);
    // The media store here drops the backfilled dimensions, which is warned about too.
    const warnings = logs.warn.filter(
      (args) =>
        !/did not record the original's dimensions/.test(String(args[0])),
    );
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /stored as 'png'.*bytes are 'svg'/);
  });

  test('an original stored under an alias renders, with one warning', async () => {
    const { logger, logs } = recordingLogger();
    const { deps, uploads, media } = decodeDeps(plainJpeg, {
      logger,
      original: { format: 'jpg' },
    });
    const { created } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 20, height: 20 }],
    });
    assert.equal(created.length, 1);
    assert.equal(uploads.length, 1);
    assert.equal(logs.warn.length, 1);
    assert.match(
      String(logs.warn[0][0]),
      /stored as 'jpg' but its bytes are 'jpeg' \(no decoder lists the stored format\); rendering it as 'jpeg'/,
    );
  });

  test('a decoder raster marked premultiplied is encoded with straight colours', async () => {
    const source = await sharp({
      create: {
        width: 8,
        height: 4,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0.5 },
      },
    })
      .png()
      .toBuffer();
    const pixels = Buffer.alloc(8 * 4 * 4);
    for (let i = 0; i < 8 * 4; i++) {
      pixels.set([50, 25, 100, 128], i * 4);
    }
    const recording = new RecordingDecoder(new SharpDecoder());
    recording.returns = {
      data: pixels,
      info: { width: 8, height: 4, channels: 4, premultiplied: true },
    };
    const { deps, uploads, media } = decodeDeps(source, {
      config: { formats: ['png'], encode: { formats: { png: {} } } },
      decoders: createDecoderSet([recording]),
    });
    await new Processor(deps).generate({
      media: media(),
      sizes: [{ fit: true }],
      formats: ['png'],
    });
    assert.equal(uploads.length, 1);
    const { data } = await sharp(uploads[0].body)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const expected = [100, 50, 200, 128];
    for (let i = 0; i < 4; i++) {
      assert.ok(
        Math.abs(data[i] - expected[i]) <= 2,
        `${[...data.subarray(0, 4)]} is not within ±2 of ${expected}`,
      );
    }
  });

  test('the SVG raster follows the capped size, not the requested one', async () => {
    const recording = new RecordingDecoder(new SvgDecoder());
    const { deps, media } = decodeDeps(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>',
      ),
      {
        config: { limits: { resultDimension: 500 } },
        decoders: createDecoderSet([recording]),
        original: { format: 'svg' },
      },
    );
    const { created } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 900, height: 900 }],
    });
    assert.deepEqual(recording.renders, [{ width: 500, height: 500 }]);
    assert.deepEqual(
      [created[0].actualWidth, created[0].actualHeight],
      [500, 500],
    );
  });

  test('an animated GIF keeps its frame delays and loop count in WebP and GIF previews', async () => {
    const { deps, uploads, media } = decodeDeps(timedGif, {
      config: { animated: true, encode: { formats: { gif: {} } } },
    });
    await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 10 }],
      formats: ['webp', 'gif'],
    });
    assert.equal(uploads.length, 2);
    for (const upload of uploads) {
      const meta = await sharp(upload.body, { animated: true }).metadata();
      assert.equal(meta.pages, 3, upload.contentType);
      assert.deepEqual(meta.delay, [100, 200, 300], upload.contentType);
      assert.equal(meta.loop, 3, upload.contentType);
    }
  });

  test('with beforeSteps an animation renders from its first frame', async () => {
    const { deps, uploads, media } = decodeDeps(timedGif, {
      config: { animated: true },
      pipeline: { beforeSteps: [(r) => r] },
    });
    await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 10 }],
      formats: ['webp'],
    });
    assert.equal(uploads.length, 1);
    const meta = await sharp(uploads[0].body, { animated: true }).metadata();
    assert.equal(meta.pages ?? 1, 1);
  });

  test('a beforeStep that returns a different size re-plans every variant from it', async () => {
    const { deps, media } = decodeDeps(redPng, {
      pipeline: {
        beforeSteps: [
          async (r) => sharpToRaster(rasterToSharp(r).resize(32, 24)),
        ],
      },
    });
    const { created } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ fit: true }, { width: 300, height: 300 }],
    });
    const dims = Object.fromEntries(
      created.map((p) => [p.sizeKey, `${p.actualWidth}x${p.actualHeight}`]),
    );
    assert.deepEqual(dims, { fit: '32x24', '300x300': '32x24' });
  });

  test('a beforeStep that resolves with anything but a one-frame Raster is RESIZE_PIPELINE_STEP_INVALID', async () => {
    const cases: Array<[string, (r: Raster) => unknown]> = [
      ['a Buffer', async (r) => rasterToSharp(r).png().toBuffer()],
      ['a Sharp instance', (r) => rasterToSharp(r)],
      [
        'a two-frame raster',
        ({ info: { width: w, height: h } }) => ({
          data: Buffer.alloc(w * h * 3 * 2),
          info: { width: w, height: h, channels: 3, frames: 2 },
        }),
      ],
      [
        'a wrong data length',
        (r) => ({ data: r.data.subarray(1), info: r.info }),
      ],
    ];
    for (const [name, step] of cases) {
      const { deps, uploads, media } = decodeDeps(redPng, {
        pipeline: { beforeSteps: [step as unknown as BeforeStep] },
      });
      await assert.rejects(
        new Processor(deps).generate({
          media: media(),
          sizes: [{ width: 20, height: 20 }],
        }),
        (err: unknown) => {
          assert.ok(err instanceof ResizeSetupError, name);
          assert.equal(err.code, 'RESIZE_PIPELINE_STEP_INVALID', name);
          assert.equal(err.retryable, true, name);
          return true;
        },
      );
      assert.equal(uploads.length, 0, name);
    }
  });

  test('an old Buffer-style beforeStep fails inside its own sharp() call', async () => {
    const oldStep = async (buf: Buffer) => sharp(buf).blur(5).toBuffer();
    const { deps, uploads } = decodeDeps(redPng, {
      pipeline: { beforeSteps: [oldStep as unknown as BeforeStep] },
    });
    await assert.rejects(
      new Processor(deps).processTask(task({ previews: [variant()] })),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Input file is missing/);
        assert.equal(ResizeError.isResizeError(err), false);
        return true;
      },
    );
    assert.equal(uploads.length, 0);
  });

  test('rendered pixels are not limited by limits.inputPixels: a variantSteps box enlarges a small source', async () => {
    const small = await sharp({
      create: { width: 20, height: 20, channels: 3, background: '#20a040' },
    })
      .png()
      .toBuffer();
    const { deps, media } = decodeDeps(small, {
      config: { limits: { inputPixels: 2000 } },
      pipeline: { variantSteps: [(img) => img] },
    });
    const { created, failed } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 50 }],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 1);
    assert.deepEqual(
      [created[0].actualWidth, created[0].actualHeight],
      [50, 50],
    );
  });

  test('the beforeSteps result is released once reduced: no upload keeps it alive', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    let stepOutput: WeakRef<Buffer> | undefined;
    const copying: BeforeStep = async (r) => {
      const data = Buffer.from(r.data);
      stepOutput = new WeakRef(data);
      return { data, info: { ...r.info } };
    };
    const { deps, media } = decodeDeps(png600, {
      pipeline: { beforeSteps: [copying] },
    });
    const alive: boolean[] = [];
    const inner = deps.storage;
    deps.storage = {
      download: (ref) => inner.download(ref),
      publicUrl: (ref) => inner.publicUrl(ref),
      upload: async (input) => {
        await new Promise((resolve) => setImmediate(resolve));
        gc();
        await new Promise((resolve) => setImmediate(resolve));
        gc();
        alive.push(stepOutput?.deref() !== undefined);
        return inner.upload(input);
      },
    };
    const { created, failed } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 60 }, { width: 40, height: 40 }],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 2);
    assert.ok(stepOutput, 'the step ran');
    assert.deepEqual(alive, [false, false]);
  });

  /**
   * The most sized rasters alive at once while `sizes` render with `concurrency`, seen from a
   * variantStep: each step keeps a WeakRef on the sized pixels it receives (Sharp's input buffer),
   * forces a GC, and counts the sizes still alive.
   */
  async function mostResidentSizes(
    sizes: SizeInput[],
    concurrency: number,
  ): Promise<{ most: number; created: number }> {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const square = await sharp({
      create: { width: 200, height: 200, channels: 3, background: '#4080c0' },
    })
      .png()
      .toBuffer();
    const refs = new Map<string, WeakRef<Buffer>>();
    let most = 0;
    // The step sees a copy, so the engine takes the reference to the sized pixels themselves.
    const inner = new SharpEngine();
    const recording: ImageEngine = {
      id: 'recording',
      formats: inner.formats,
      animatedFormats: inner.animatedFormats,
      encode: (raster, req, opts) => inner.encode(raster, req, opts),
      resize: async (frame, req, opts) => {
        const out = await inner.resize(frame, req, opts);
        refs.set(`${req.width}x${req.height}`, new WeakRef(out.data));
        return out;
      },
    };
    const watch: VariantStep = async (raster) => {
      await new Promise((resolve) => setImmediate(resolve));
      gc();
      await new Promise((resolve) => setImmediate(resolve));
      gc();
      const alive = [...refs.values()].filter((r) => r.deref() !== undefined);
      most = Math.max(most, alive.length);
      return raster;
    };
    const { deps, media } = decodeDeps(square, {
      config: { concurrency },
      pipeline: { variantSteps: [watch] },
    });
    deps.engine = recording;
    const { created } = await new Processor(deps).generate({
      media: media(),
      sizes,
    });
    return { most, created: created.length };
  }

  test('sized rasters resident at once are bounded by concurrency: one geometry asked by width and by height', async () => {
    const { most, created } = await mostResidentSizes(
      [
        { width: 60 },
        { width: 50 },
        { width: 40 },
        { height: 60 },
        { height: 50 },
        { height: 40 },
      ],
      1,
    );
    assert.equal(created, 6);
    assert.equal(most, 1);
  });

  test('sized rasters resident at once are bounded by concurrency: the same widths with other filters', async () => {
    const { most, created } = await mostResidentSizes(
      [
        { width: 30 },
        { width: 40 },
        { width: 50 },
        { width: 30, filters: { tint: 'a' } },
        { width: 40, filters: { tint: 'a' } },
        { width: 50, filters: { tint: 'a' } },
      ],
      2,
    );
    assert.equal(created, 6);
    assert.ok(most <= 2, `${most} sizes resident with concurrency 2`);
  });

  test('previews come back in request order when the sizes are rendered grouped', async () => {
    const { deps, media } = decodeDeps(png600, { config: { concurrency: 1 } });
    const { created } = await new Processor(deps).generate({
      media: media(),
      sizes: [
        { width: 60, height: 60 },
        { width: 50, height: 50 },
        { width: 60, height: 60, filters: { tint: 'b' } },
      ],
    });
    assert.deepEqual(
      created.map((p) => [p.sizeKey, p.filters?.tint ?? null]),
      [
        ['60x60', null],
        ['50x50', null],
        ['60x60', 'b'],
      ],
    );
  });

  const svgBudgetCases: {
    name: string;
    svg: string;
    limits: { sourcePixels: number; inputPixels?: number };
    width: number;
  }[] = [
    {
      name: '10×11 at sourcePixels 150',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="11"><rect width="10" height="11" fill="red"/></svg>',
      limits: { sourcePixels: 150, inputPixels: 1000 },
      width: 20,
    },
    {
      name: '10×10 at sourcePixels 213',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>',
      limits: { sourcePixels: 213 },
      width: 30,
    },
    {
      name: '10.4×10.4 at sourcePixels 420',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10.4" height="10.4"><rect width="10.4" height="10.4" fill="red"/></svg>',
      limits: { sourcePixels: 420, inputPixels: 1000 },
      width: 30,
    },
    {
      name: '10.4×10.4 at sourcePixels 841',
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10.4" height="10.4"><rect width="10.4" height="10.4" fill="red"/></svg>',
      limits: { sourcePixels: 841, inputPixels: 1000 },
      width: 30,
    },
  ];
  for (const { name, svg, limits, width } of svgBudgetCases) {
    test(`an SVG whose rounded raster would pass the pixel budget renders within it (${name}), eager and queued`, async () => {
      const recording = new RecordingDecoder(new SvgDecoder());
      const rasters: number[] = [];
      const inner = recording.render.bind(recording);
      recording.render = async (bytes, box, opts) => {
        const raster = await inner(bytes, box, opts);
        rasters.push(raster.info.width * raster.info.height);
        return raster;
      };
      const { deps, appendCalls, media } = decodeDeps(Buffer.from(svg), {
        config: { limits },
        decoders: createDecoderSet([recording]),
        original: { format: 'svg' },
      });
      const processor = new Processor(deps);
      const { created, failed } = await processor.generate({
        media: media(),
        sizes: [{ width }],
      });
      assert.equal(failed, 0);
      assert.equal(created.length, 1);
      await processor.processTask(
        task({
          previews: [
            variant({
              sizeKey: `${width}w`,
              requestedWidth: width,
              requestedHeight: undefined,
            }),
          ],
        }),
      );
      assert.equal(appendCalls.length, 2);
      const budget = Math.min(
        limits.sourcePixels,
        (limits as { inputPixels?: number }).inputPixels ?? Infinity,
      );
      assert.equal(rasters.length, 2);
      for (const pixels of rasters) {
        assert.ok(pixels <= budget, `${pixels} px over the ${budget} budget`);
      }
    });
  }

  test('a decoder raster over the pixel budget is refused with RESIZE_SOURCE_TOO_LARGE and the media id', async () => {
    const pdf = new RecordingDecoder(new TestPdfDecoder());
    // A decoder that ignores its box: 100×100 against a 5000-pixel budget.
    pdf.returns = {
      data: Buffer.alloc(100 * 100 * 3),
      info: { width: 100, height: 100, channels: 3 },
    };
    const { deps, uploads, media } = decodeDeps(fakePdf(40, 40, [9, 9, 9]), {
      config: { limits: { inputPixels: 5000 } },
      decoders: createDecoderSet([pdf]),
      original: { format: 'pdf' },
    });
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeMediaError);
        assert.equal(err.code, 'RESIZE_SOURCE_TOO_LARGE');
        assert.equal(err.retryable, false);
        assert.equal(err.mediaId, 'm1');
        return true;
      },
    );
    assert.equal(uploads.length, 0);
  });

  test('a host media error with private state is annotated in place: the same object, its methods working', async () => {
    class HostPageError extends ResizeMediaError {
      readonly #detail: string;
      constructor(detail: string) {
        super('host: page unreadable', {
          code: 'HOST_PAGE',
          retryable: false,
        });
        this.#detail = detail;
      }
      detail(): string {
        return this.#detail;
      }
    }
    const thrown = new HostPageError('page 3 is encrypted');
    const recording = new RecordingDecoder(new SharpDecoder());
    recording.rejectWith = thrown;
    const { deps, media } = decodeDeps(redPng, {
      decoders: createDecoderSet([recording]),
    });
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => {
        assert.equal(err, thrown);
        assert.equal(thrown.detail(), 'page 3 is encrypted');
        assert.equal(thrown.mediaId, 'm1');
        assert.equal(thrown.name, 'HostPageError');
        assert.match(thrown.message, /host: page unreadable \(media m1\)/);
        return true;
      },
    );
  });

  test('a frozen media error from a decoder becomes a plain ResizeMediaError with it as cause', async () => {
    const frozen = Object.freeze(
      new ResizeMediaError('host: frozen refusal', {
        code: 'HOST_FROZEN',
        retryable: false,
      }),
    );
    const recording = new RecordingDecoder(new SharpDecoder());
    recording.rejectWith = frozen;
    const { deps, media } = decodeDeps(redPng, {
      decoders: createDecoderSet([recording]),
    });
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => {
        assert.notEqual(err, frozen);
        assert.ok(err instanceof ResizeMediaError);
        assert.equal(err.name, 'ResizeMediaError');
        assert.equal(err.mediaId, 'm1');
        assert.equal(err.code, 'HOST_FROZEN');
        assert.equal(err.retryable, false);
        assert.equal(err.cause, frozen);
        assert.match(err.message, /host: frozen refusal \(media m1\)/);
        assert.equal(frozen.mediaId, undefined);
        return true;
      },
    );
  });

  test('a media error whose mediaId setter throws becomes a plain ResizeMediaError with it as cause', async () => {
    class HostGuardedError extends ResizeMediaError {}
    const guarded = new HostGuardedError('host: guarded refusal', {
      code: 'HOST_GUARDED',
      retryable: false,
    });
    Object.defineProperty(guarded, 'mediaId', {
      configurable: true,
      get: () => undefined,
      set: () => {
        throw new Error('host: mediaId is set by the host only');
      },
    });
    const recording = new RecordingDecoder(new SharpDecoder());
    recording.rejectWith = guarded;
    const { deps, media } = decodeDeps(redPng, {
      decoders: createDecoderSet([recording]),
    });
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => {
        assert.notEqual(err, guarded);
        assert.ok(err instanceof ResizeMediaError);
        assert.equal(err.name, 'ResizeMediaError');
        assert.equal(err.mediaId, 'm1');
        assert.equal(err.code, 'HOST_GUARDED');
        assert.equal(err.retryable, false);
        assert.equal(err.cause, guarded);
        assert.match(err.message, /host: guarded refusal \(media m1\)/);
        assert.equal(guarded.message, 'host: guarded refusal');
        return true;
      },
    );
  });

  test('a driver refusal with no readable message and no room for the id gets a text that blames no decoder', async () => {
    const refusal = new ResizeMediaError('host: refused', {
      code: 'HOST_REFUSED',
      retryable: false,
    });
    Object.defineProperty(refusal, 'message', {
      get: () => {
        throw new Error('host: the message is private');
      },
    });
    Object.freeze(refusal);
    const { deps, media } = decodeDeps(redPng);
    deps.storage.download = async () => {
      throw refusal;
    };
    await assert.rejects(
      new Processor(deps).generate({ media: media(), sizes: [{ width: 10 }] }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeMediaError);
        assert.equal(err.message, 'resize: the source was refused (media m1)');
        assert.equal(err.code, 'HOST_REFUSED');
        assert.equal(err.retryable, false);
        assert.equal(err.cause, refusal);
        return true;
      },
    );
  });

  test("a host decoder's ResizeMediaError subclass keeps its class and name, and gains the media id", async () => {
    class HostDecodeError extends ResizeMediaError {}
    const recording = new RecordingDecoder(new SharpDecoder());
    recording.rejectWith = new HostDecodeError('host: page is encrypted', {
      code: 'HOST_ENCRYPTED',
      retryable: false,
    });
    const { deps, media } = decodeDeps(redPng, {
      decoders: createDecoderSet([recording]),
    });
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => {
        assert.ok(err instanceof HostDecodeError);
        assert.equal((err as Error).name, 'HostDecodeError');
        assert.equal(err.mediaId, 'm1');
        assert.equal(err.code, 'HOST_ENCRYPTED');
        assert.equal(err.retryable, false);
        assert.equal(ResizeError.isResizeError(err), true);
        assert.match(err.message, /host: page is encrypted \(media m1\)/);
        assert.equal(err, recording.rejectWith);
        return true;
      },
    );
  });

  test('an SVG preview output fails its variant with RESIZE_SVG_PUBLIC_PREVIEW naming the media', async () => {
    // An engine whose encoder reports SVG output (Sharp writes none; a custom engine could).
    const inner = new SharpEngine();
    const svgEngine: ImageEngine = {
      id: 'svg-output',
      formats: inner.formats,
      animatedFormats: inner.animatedFormats,
      resize: (frame, req, opts) => inner.resize(frame, req, opts),
      encode: async () => ({
        data: Buffer.from('<svg/>'),
        format: 'svg',
        contentType: 'image/svg+xml',
        width: 20,
        height: 20,
      }),
    };
    const { logger, logs } = recordingLogger();
    const { deps, uploads, media } = decodeDeps(redPng, { logger });
    deps.engine = svgEngine;
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => err instanceof ResizeGenerateError,
    );
    assert.equal(uploads.length, 0);
    assert.deepEqual(logs.error, []);
    const [message, err] = logs.warn[0];
    assert.match(String(message), /variant .* failed for media m1/);
    assert.ok(err instanceof ResizeMediaError);
    assert.equal(err.code, 'RESIZE_SVG_PUBLIC_PREVIEW');
    // Only a custom engine reaches it, and a deploy with a fixed engine can succeed.
    assert.equal(err.retryable, true);
    assert.equal(err.mediaId, 'm1');
    assert.match(err.message, /\(media m1\)$/);
  });

  test('the engine gets the limits and the task signal on every call, the reduction after beforeSteps included', async () => {
    const inner = new SharpEngine();
    const calls: [string, EngineCallOptions][] = [];
    const recording: ImageEngine = {
      id: 'recording',
      formats: inner.formats,
      animatedFormats: inner.animatedFormats,
      resize: (frame, req, opts) => {
        calls.push([req.coverBox ? 'reduce' : 'resize', opts]);
        return inner.resize(frame, req, opts);
      },
      encode: (raster, req, opts) => {
        calls.push(['encode', opts]);
        return inner.encode(raster, req, opts);
      },
    };
    const { deps } = decodeDeps(redPng, {
      pipeline: { beforeSteps: [(raster) => raster] },
    });
    deps.engine = recording;
    const { signal } = new AbortController();
    await new Processor(deps).processTask(task({ previews: [variant()] }), {
      signal,
    });
    assert.deepEqual(
      calls.map(([call]) => call),
      ['reduce', 'resize', 'encode'],
    );
    for (const [call, opts] of calls) {
      assert.equal(opts.signal, signal, call);
      assert.deepEqual(opts.limits, deps.config.limits, call);
    }
  });

  test('a storage upload that returns no locator fails its variant with RESIZE_PREVIEW_STORAGE_REF_INVALID, retryable', async () => {
    const { logger, logs } = recordingLogger();
    const { deps, media } = decodeDeps(redPng, { logger });
    deps.storage.upload = async () => null;
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => err instanceof ResizeGenerateError,
    );
    const [message, err] = logs.warn[0];
    assert.match(String(message), /variant .* failed for media m1/);
    assert.ok(err instanceof ResizeStorageError);
    assert.equal(err.code, 'RESIZE_PREVIEW_STORAGE_REF_INVALID');
    assert.equal(err.retryable, true);
  });

  // A host step that knows its variant can never be made.
  const refuse = (): never => {
    throw new ResizeMediaError('resize: this variant cannot be made', {
      code: 'TEST_VARIANT_REFUSED',
      retryable: false,
    });
  };

  describe('RESIZE_WORKER_INCOMPLETE and the failures behind it', () => {
    const bigger = variant({
      sizeKey: '30x30',
      requestedWidth: 30,
      requestedHeight: 30,
    });
    const incomplete = async (
      deps: ProcessorDeps,
      previews: MissingPreview[],
    ) => {
      let thrown: unknown;
      await assert.rejects(
        new Processor(deps).processTask(task({ previews })),
        (err: unknown) => {
          thrown = err;
          return (
            err instanceof ResizeGenerateError &&
            err.code === 'RESIZE_WORKER_INCOMPLETE'
          );
        },
      );
      return thrown as ResizeGenerateError;
    };

    test('RESIZE_WORKER_INCOMPLETE is not retryable when every missing variant failed with retryable false', async () => {
      const { deps } = decodeDeps(redPng, {
        pipeline: { variantSteps: [refuse] },
      });
      const err = await incomplete(deps, [variant(), bigger]);
      assert.equal(err.missing.length, 2);
      assert.equal(err.retryable, false);
    });

    test('RESIZE_WORKER_INCOMPLETE stays retryable when one missing variant failed with true', async () => {
      const { deps } = decodeDeps(redPng, {
        pipeline: {
          variantSteps: [
            (_img, { variant: v }) => {
              if (v.sizeKey === '30x30') {
                throw new Error('a passing failure');
              }
              return refuse();
            },
          ],
        },
      });
      const err = await incomplete(deps, [variant(), bigger]);
      assert.equal(err.missing.length, 2);
      assert.equal(err.retryable, true);
    });

    test('RESIZE_WORKER_INCOMPLETE stays retryable for a missing variant with no recorded failure', async () => {
      const { deps } = decodeDeps(redPng, {
        pipeline: {
          variantSteps: [
            (img, { variant: v }) => (v.sizeKey === '30x30' ? img : refuse()),
          ],
        },
      });
      // The store leaves the rendered row out: it is missing, and no failure says why.
      deps.media = fakeMedia({
        load: async () => mediaDoc(),
        appendPreviews: async () => [],
      });
      const err = await incomplete(deps, [variant(), bigger]);
      assert.equal(err.missing.length, 2);
      assert.equal(err.retryable, true);
    });

    test('an unconfigured format stays retryable: a rolling deploy can add it', async () => {
      const { deps } = decodeDeps(redPng);
      const alone = await incomplete(deps, [variant({ format: 'jpg' })]);
      assert.equal(alone.retryable, true);
      // Beside a variant that can never be made, too.
      const { deps: refusing } = decodeDeps(redPng, {
        pipeline: { variantSteps: [refuse] },
      });
      const beside = await incomplete(refusing, [
        variant(),
        variant({ format: 'jpg' }),
      ]);
      assert.equal(beside.missing.length, 2);
      assert.equal(beside.retryable, true);
    });
  });

  describe('RESIZE_GENERATE_FAILED and the failures behind it', () => {
    const generateFailure = async (
      deps: ProcessorDeps,
      media: MediaLike,
    ): Promise<ResizeGenerateError> => {
      let thrown: unknown;
      await assert.rejects(
        new Processor(deps).generate({
          media,
          sizes: [
            { width: 20, height: 20 },
            { width: 30, height: 30 },
          ],
        }),
        (err: unknown) => {
          thrown = err;
          return (
            err instanceof ResizeGenerateError &&
            err.code === 'RESIZE_GENERATE_FAILED'
          );
        },
      );
      return thrown as ResizeGenerateError;
    };

    test('RESIZE_GENERATE_FAILED is not retryable when every variant failed with retryable false', async () => {
      const { deps, media } = decodeDeps(redPng, {
        pipeline: { variantSteps: [refuse] },
      });
      const err = await generateFailure(deps, media());
      assert.equal(err.failed, 2);
      assert.equal(err.retryable, false);
    });

    test('RESIZE_GENERATE_FAILED stays retryable when one variant failed with true', async () => {
      const { deps, media } = decodeDeps(redPng, {
        pipeline: {
          variantSteps: [
            (_img, { variant: v }) => {
              if (v.sizeKey === '30x30') {
                throw new Error('a passing failure');
              }
              return refuse();
            },
          ],
        },
      });
      const err = await generateFailure(deps, media());
      assert.equal(err.failed, 2);
      assert.equal(err.retryable, true);
    });

    test('RESIZE_GENERATE_FAILED stays retryable when the store left a rendered row out', async () => {
      const { deps, media } = decodeDeps(redPng, {
        pipeline: {
          variantSteps: [
            (img, { variant: v }) => (v.sizeKey === '30x30' ? img : refuse()),
          ],
        },
      });
      // One variant can never be made, and a retry can still store the other.
      deps.media = fakeMedia({
        load: async () => mediaDoc(),
        appendPreviews: async () => [],
      });
      const err = await generateFailure(deps, media());
      assert.equal(err.failed, 1);
      assert.equal(err.retryable, true);
    });
  });

  test('JPEG bytes stored as png render as jpeg, with a warning naming both formats', async () => {
    const { logger, logs } = recordingLogger();
    const { deps, media } = decodeDeps(plainJpeg, {
      logger,
      original: { format: 'png' },
    });
    const { created } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 20, height: 20 }],
    });
    assert.equal(created.length, 1);
    assert.equal(logs.warn.length, 1);
    assert.match(
      String(logs.warn[0][0]),
      /media m1 is stored as 'png' but its bytes are 'jpeg' \(its decoder read another of its formats\); rendering it as 'jpeg'/,
    );
  });

  test('an eager source mismatch warning says resize generate', async () => {
    const { logger, logs } = recordingLogger();
    const { deps, media } = decodeDeps(plainJpeg, {
      logger,
      original: { format: 'png' },
    });
    await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 20, height: 20 }],
    });
    assert.match(String(logs.warn[0][0]), /^resize generate: media m1 /);
  });

  test('a queued source mismatch warning still says resize worker', async () => {
    const { logger, logs } = recordingLogger();
    const { deps } = decodeDeps(plainJpeg, {
      logger,
      original: { format: 'png' },
    });
    await new Processor(deps).processTask(task({ previews: [variant()] }));
    assert.match(String(logs.warn[0][0]), /^resize worker: media m1 /);
  });

  test('an eager variant failure says resize generate', async () => {
    const { logger, logs } = recordingLogger();
    const { deps, media } = decodeDeps(redPng, { logger });
    deps.storage.upload = async () => {
      throw new Error('upload down');
    };
    await assert.rejects(
      new Processor(deps).generate({
        media: media(),
        sizes: [{ width: 20, height: 20 }],
      }),
      (err: unknown) => err instanceof ResizeGenerateError,
    );
    assert.match(String(logs.warn[0][0]), /^resize generate: variant /);
  });

  test('a queued variant failure still says resize worker', async () => {
    const { logger, logs } = recordingLogger();
    const { deps } = decodeDeps(redPng, { logger });
    deps.storage.upload = async () => {
      throw new Error('upload down');
    };
    await assert.rejects(
      new Processor(deps).processTask(task({ previews: [variant()] })),
      { code: 'RESIZE_WORKER_INCOMPLETE' },
    );
    assert.match(String(logs.warn[0][0]), /^resize worker: variant /);
  });

  test('a host decoder that lists the stored format and refuses: the warning names the decoders, not two equal formats', async () => {
    class RefusingJpeg extends SourceDecoder {
      readonly formats = ['jpeg'];
      async inspect(): Promise<SourceInfo> {
        throw new ResizeMediaError('host: not mine', {
          code: 'RESIZE_SOURCE_FORMAT_UNSUPPORTED',
          retryable: false,
        });
      }
      async render(): Promise<Raster> {
        throw new Error('never rendered');
      }
    }
    const { logger, logs } = recordingLogger();
    const { deps, media } = decodeDeps(plainJpeg, {
      decoders: createDecoderSet([new RefusingJpeg()]),
      logger,
      original: { format: 'jpeg' },
    });
    const { created } = await new Processor(deps).generate({
      media: media(),
      sizes: [{ width: 20, height: 20 }],
    });
    assert.equal(created.length, 1);
    assert.equal(logs.warn.length, 1);
    const message = String(logs.warn[0][0]);
    assert.doesNotMatch(message, /but its bytes are/);
    assert.match(
      message,
      /^resize generate: media m1 is stored as 'jpeg'; the first decoder listing 'jpeg' refused these bytes, and another decoder read them/,
    );
  });
});

describe('what processTask resolves', () => {
  const sizes = ['20x20', '30x30', '40x40'].map((sizeKey) => {
    const side = Number(sizeKey.split('x')[0]);
    return variant({ sizeKey, requestedWidth: side, requestedHeight: side });
  });
  const stored = (sizeKey: string) =>
    ({
      sizeKey,
      format: 'jpeg',
      storageRef: { key: sizeKey },
      contentType: 'image/jpeg',
    }) as unknown as Preview;

  test('processTask resolves what it rendered', async () => {
    const deps = processorDeps();
    const doc = stampFresh(
      mediaDoc({
        original: { width: 64, height: 48 },
        previews: [stored('20x20'), stored('30x30')],
      }),
      { config: deps.config },
    );
    deps.media = makeMediaStore(doc).mediaStore;
    assert.deepEqual(
      await new Processor(deps).processTask(task({ previews: sizes })),
      { requested: 3, rendered: 1 },
    );
  });

  test('a task whose previews are all fresh rendered nothing', async () => {
    const deps = processorDeps();
    const doc = stampFresh(
      mediaDoc({
        original: { width: 64, height: 48 },
        previews: sizes.map((size) => stored(size.sizeKey)),
      }),
      { config: deps.config },
    );
    deps.media = makeMediaStore(doc).mediaStore;
    assert.deepEqual(
      await new Processor(deps).processTask(task({ previews: sizes })),
      { requested: 3, rendered: 0 },
    );
  });

  test('a media with no document rendered nothing', async () => {
    const deps = processorDeps();
    deps.media = makeMediaStore(null).mediaStore;
    assert.deepEqual(
      await new Processor(deps).processTask(task({ previews: sizes })),
      { requested: 3, rendered: 0 },
    );
  });

  test('a media deleted while the task ran counts as nothing rendered', async () => {
    const deps = processorDeps();
    let loads = 0;
    deps.media = fakeMedia({
      load: async () => {
        loads += 1;
        return loads === 1 ? mediaDoc() : null;
      },
    });
    assert.deepEqual(
      await new Processor(deps).processTask(task({ previews: sizes })),
      { requested: 3, rendered: 0 },
    );
    assert.equal(loads, 2);
  });
});

// ---------------------------------------------------------------------------
// processTask — download / metadata / beforeSteps
// ---------------------------------------------------------------------------

describe('processTask — source handling', () => {
  test('no media doc → logged no-op success (nothing uploaded)', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(null);
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(task({ previews: [variant()] }));
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test('persisted original without a key → ResizeNoOriginalError before download', async () => {
    installApp();
    const base = makeStorage(redPng);
    let downloadCalls = 0;
    const storage: ResizeStorage = Object.assign({}, base.storage, {
      download: async () => {
        downloadCalls += 1;
        return redPng;
      },
    });
    // @ts-expect-error a JS host may store an original without a storageRef
    const { mediaStore } = makeMediaStore({
      id: 'm1',
      original: {},
      previews: [],
    } as MediaLike);
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(
      () => processTask(task({ previews: [variant()] })),
      (err: unknown) => {
        assert.ok(err instanceof ResizeNoOriginalError);
        assert.equal(err.code, 'RESIZE_NO_ORIGINAL');
        assert.equal(err.mediaId, 'm1');
        return true;
      },
    );
    assert.equal(downloadCalls, 0);
  });

  test('SVG original → raster preview persisted by the normal worker', async () => {
    installApp();
    const { storage, uploads } = makeStorage(smallSvg);
    const { mediaStore, appendCalls } = makeMediaStore(
      mediaDoc({
        original: {
          storageRef: { key: 'uploads/x.svg' },
          contentType: 'image/svg+xml',
        },
      }),
    );
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '200x200',
            requestedWidth: 200,
            requestedHeight: 200,
          }),
        ],
      }),
    );
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].visibility, 'public');
    assert.equal(uploads[0].contentType, 'image/jpeg');
    assert.equal((await sharp(uploads[0].body).metadata()).width, 200);
    assert.equal(appendCalls.length, 1);
    assert.equal(appendCalls[0].previews[0].format, 'jpeg');
  });

  test('an undecodable source → throws (fails the task for retry/DLQ)', async () => {
    installApp();
    const { storage } = makeStorage(
      Buffer.from('this is definitely not an image'),
    );
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(() => processTask(task({ previews: [variant()] })));
  });

  test('sourcePixels guard → throws before any decode/upload', async () => {
    installApp({ limits: { sourcePixels: 10 } }); // redPng is 64×48 = 3072 px
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(
      () => processTask(task({ previews: [variant()] })),
      /sourcePixels/,
    );
    assert.equal(uploads.length, 0);
  });

  test('a beforeSteps result over the pixel limits is RESIZE_SOURCE_TOO_LARGE with retryable: false', async () => {
    installApp({ limits: { sourcePixels: 4000 } }); // redPng is 64×48 = 3072 px
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(mediaDoc());
    const grown = await sharp({
      create: { width: 100, height: 100, channels: 3, background: '#000000' },
    })
      .png()
      .toBuffer();
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: {
        default: { beforeSteps: [async () => sharpToRaster(sharp(grown))] },
      },
    });
    await assert.rejects(
      () => processTask(task({ previews: [variant()] })),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SOURCE_TOO_LARGE' &&
        /processed source exceeds/.test(err.message) &&
        err.retryable === false,
    );
    assert.equal(uploads.length, 0);
  });

  test('inputPixels < source → rejected consistently at the guarded decode (orientation-6 source)', async () => {
    // inputPixels below the source pixel count, but sourcePixels stays huge (default) so the
    // sourcePixels guard does NOT catch it — every worker sharp() call must carry
    // limitInputPixels, so the guarded metadata/normalize decode rejects it.
    installApp({ limits: { inputPixels: 100 } }); // orientedJpeg 64×48 = 3072 px > 100
    const { storage, uploads } = makeStorage(orientedJpeg);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(
      () => processTask(task({ previews: [variant()] })),
      /pixel limit/i,
    );
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test('beforeSteps run ONCE and see DISPLAY-orientation pixels (orientation-6 source)', async () => {
    installApp();
    const { storage } = makeStorage(orientedJpeg);
    let calls = 0;
    const seenDims: Array<{ w: number; h: number; scale: number }> = [];
    const pipeline: Pipeline = {
      beforeSteps: [
        (raster, { scale }) => {
          calls += 1;
          seenDims.push({
            w: raster.info.width,
            h: raster.info.height,
            scale,
          });
          return raster;
        },
      ],
    };
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await processTask(task({ previews: [variant()] }));
    assert.equal(calls, 1);
    assert.deepEqual(seenDims, [{ w: 48, h: 64, scale: 1 }]); // swapped → display orientation
  });

  test('a beforeStep through the Sharp helpers keeps the final orientation', async () => {
    installApp();
    const { storage, uploads } = makeStorage(orientedJpeg);
    const pipeline: Pipeline = {
      // NO .rotate() here: the raster a step receives is already upright and carries no EXIF.
      beforeSteps: [async (r) => sharpToRaster(rasterToSharp(r))],
    };
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await processTask(task({ previews: [fitVariant] }));
    const m = await sharp(uploads[0].body).metadata();
    assert.equal(m.width, 48);
    assert.equal(m.height, 64); // still portrait, not sideways
  });
});

// ---------------------------------------------------------------------------
// processTask — per-variant resize / encode / persist
// ---------------------------------------------------------------------------

describe('processTask — variants', () => {
  test('skips an existing preview', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const existing = {
      sizeKey: '20x20',
      format: 'jpeg',
      storageRef: { key: 'e' },
      contentType: 'image/jpeg',
    } as unknown as Preview;
    const doc = mediaDoc({
      original: { width: 64, height: 48 },
      previews: [existing],
    });
    const { mediaStore, appendCalls } = makeMediaStore(doc);
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    stampFresh(doc, { config: r.config });
    await processTask(task({ previews: [variant()] }));
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test('renders only the previews of a task that are not stored yet', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const existing = {
      sizeKey: '20x20',
      format: 'jpeg',
      storageRef: { key: 'e' },
      contentType: 'image/jpeg',
    } as unknown as Preview;
    const doc = mediaDoc({
      original: { width: 64, height: 48 },
      previews: [existing],
    });
    const { mediaStore } = makeMediaStore(doc);
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    stampFresh(doc, { config: r.config });
    await processTask(
      task({ previews: [variant(), variant({ format: 'webp' })] }),
    );
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].contentType, 'image/webp');
  });

  test('variantSteps receive { variant } (with filters) and run in registration order', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const order: number[] = [];
    let seenFilters: unknown;
    const pipeline: Pipeline = {
      variantSteps: [
        async (img) => {
          order.push(1);
          return img;
        },
        async (img, { variant: v }) => {
          order.push(2);
          seenFilters = v.filters;
          return img;
        },
      ],
    };
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await processTask(task({ previews: [variant({ filters: { blur: 3 } })] }));
    assert.deepEqual(order, [1, 2]);
    assert.deepEqual(seenFilters, { blur: 3 });
  });

  test('a filtered variant produces a distinct preview row (filters persisted)', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const pipeline: Pipeline = {
      variantSteps: [
        async (r, { variant: v }) =>
          v.filters?.blur
            ? sharpToRaster(rasterToSharp(r).blur(Number(v.filters.blur)))
            : r,
      ],
    };
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await processTask(
      task({
        previews: [variant(), variant({ filters: { blur: 5 } })],
      }),
    );
    assert.equal(uploads.length, 2);
    assert.equal(appendCalls.length, 1);
    assert.equal(appendCalls[0].previews.length, 2);
    const filtered = appendCalls[0].previews.find((p) => p.filters);
    assert.deepEqual(filtered?.filters, { blur: 5 });
  });

  test('per-format encode: bodies really are jpeg/webp/avif; dims + contentType from encoded info', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant({ format: 'jpeg' }),
          variant({ format: 'webp' }),
          variant({ format: 'avif' }),
        ],
      }),
    );
    const byExt = Object.fromEntries(
      uploads.map((u) => [u.key.split('.').pop() as string, u]),
    );
    assert.equal((await sharp(byExt.jpeg.body).metadata()).format, 'jpeg');
    assert.equal((await sharp(byExt.webp.body).metadata()).format, 'webp');
    // sharp reads AVIF back as its HEIF container ('heif' + compression 'av1') — this
    // proves the body really is AVIF-encoded.
    const avifMeta = await sharp(byExt.avif.body).metadata();
    assert.equal(avifMeta.format, 'heif');
    assert.equal(avifMeta.compression, 'av1');
    // contentType from the ACTUAL encoded info.format — with the one container
    // normalization: 'heif' from the AVIF encoder → the registered web type image/avif
    // (browser <picture type="image/avif"> negotiation breaks on image/heif).
    assert.equal(byExt.jpeg.contentType, 'image/jpeg');
    assert.equal(byExt.webp.contentType, 'image/webp');
    assert.equal(byExt.avif.contentType, 'image/avif');
    // The persisted row keeps format 'avif' (identity/encoder) with contentType image/avif.
    const avifRow = appendCalls[0].previews.find((p) => p.format === 'avif');
    assert.equal(avifRow?.format, 'avif');
    assert.equal(avifRow?.contentType, 'image/avif');
    // actualWidth/Height from encoded info — 20×20 cover on a 64×48 source.
    for (const p of appendCalls[0].previews) {
      assert.equal(p.actualWidth, 20);
      assert.equal(p.actualHeight, 20);
    }
  });

  test('encodes a TIFF selected and configured without a format-specific code branch', async () => {
    installApp({
      formats: ['tiff'],
      encode: { formats: { tiff: { compression: 'lzw' } } },
    });
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });

    await processTask(task({ previews: [variant({ format: 'tiff' })] }));

    assert.equal((await sharp(uploads[0].body).metadata()).format, 'tiff');
    assert.equal(uploads[0].contentType, 'image/tiff');
    assert.equal(appendCalls[0].previews[0].format, 'tiff');
  });

  test('labels HEIF configured with AV1 compression as an AVIF container', async () => {
    installApp({
      formats: ['heif'],
      encode: { formats: { heif: { compression: 'av1' } } },
    });
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });

    await processTask(task({ previews: [variant({ format: 'heif' })] }));

    const metadata = await sharp(uploads[0].body).metadata();
    assert.equal(metadata.format, 'heif');
    assert.equal(metadata.compression, 'av1');
    assert.match(uploads[0].key, /\.avif$/);
    assert.equal(uploads[0].contentType, 'image/avif');
    assert.equal(appendCalls[0].previews[0].format, 'heif');
    assert.equal(appendCalls[0].previews[0].contentType, 'image/avif');
  });

  // Public previews are stored with an immutable cache header, which is safe only while every
  // preview gets a new random key: a re-rendered preview must never reuse an old URL.
  test('a stored preview has a random key under previews/, new on every render', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });

    // The store never records the rows, so the second task renders the same variant again.
    await processTask(task({ previews: [variant()] }));
    await processTask(task({ previews: [variant()] }));

    assert.equal(appendCalls.length, 2);
    const [first, second] = appendCalls.map((call) =>
      refKey(call.previews[0].storageRef),
    );
    assert.match(first, /^previews\/[0-9a-f]{32}\.\w+$/);
    assert.match(second, /^previews\/[0-9a-f]{32}\.\w+$/);
    assert.notEqual(first, second, 'each render gets a new key');
  });

  test('transparent PNG → jpeg variant is flattened onto the background (not black)', async () => {
    installApp();
    const { storage, uploads } = makeStorage(alphaPng);
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '10x10',
            requestedWidth: 10,
            requestedHeight: 10,
          }),
        ],
      }),
    );
    const px = await sharp(uploads[0].body)
      .extract({ left: 0, top: 0, width: 1, height: 1 })
      .raw()
      .toBuffer();
    assert.ok(px[0] > 200, `expected flattened white, got r=${px[0]}`);
  });

  test('cover branch clamps each side to limits.resultDimension', async () => {
    installApp({ limits: { resultDimension: 100 } });
    // 400×300 is larger than the requested 300×300 box, so it is cover-cropped, to the cap.
    const { storage } = makeStorage(bigPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '300x300',
            requestedWidth: 300,
            requestedHeight: 300,
          }),
        ],
      }),
    );
    const p = appendCalls[0].previews[0];
    assert.equal(p.actualWidth, 100);
    assert.equal(p.actualHeight, 100);
  });

  test('fit uses inside+withoutEnlargement — no upscale of a small source', async () => {
    installApp();
    const { storage } = makeStorage(redPng); // 64×48
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(task({ previews: [fitVariant] }));
    const p = appendCalls[0].previews[0];
    assert.equal(p.actualWidth, 64); // ≤ maxSize box, and NOT the box (2000×1200)
    assert.equal(p.actualHeight, 48);
    assert.equal(p.fit, true);
  });
});

// ---------------------------------------------------------------------------
// processTask — persistence, observers, poison guard, backfill, abort, concurrency
// ---------------------------------------------------------------------------

describe('processTask — persistence & failure handling', () => {
  test('ONE appendPreviews call; backfill dims are display-swapped when original dims missing', async () => {
    installApp();
    const { storage } = makeStorage(orientedJpeg); // display 48×64
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc()); // no original dims
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '10x10',
            requestedWidth: 10,
            requestedHeight: 10,
          }),
        ],
      }),
    );
    assert.equal(appendCalls.length, 1);
    assert.deepEqual(appendCalls[0].backfillDims, { width: 48, height: 64 });
  });

  test('no dims backfill when the original already carries width/height', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(
      mediaDoc({
        original: {
          storageRef: { key: 'uploads/orig' },
          width: 64,
          height: 48,
        },
      }),
    );
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(task({ previews: [variant()] }));
    assert.equal(appendCalls.length, 1);
    assert.equal(appendCalls[0].backfillDims, undefined);
  });

  test('onPreviewGenerated fired once per pushed preview', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(mediaDoc());
    const fired: Preview[] = [];
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      hooks: {
        onPreviewGenerated: (preview: unknown) => {
          fired.push(preview as Preview);
        },
      },
    });
    await processTask(
      task({
        previews: [variant({ format: 'jpeg' }), variant({ format: 'webp' })],
      }),
    );
    assert.equal(fired.length, 2);
  });

  test('poison variant with zero successes → processTask THROWS', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const pipeline: Pipeline = {
      variantSteps: [
        async () => {
          throw new Error('poison');
        },
      ],
    };
    // Stored dimensions: nothing to backfill, so nothing at all to persist.
    const { mediaStore, appendCalls } = makeMediaStore(
      mediaDoc({ original: { width: 64, height: 48 } }),
    );
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await assert.rejects(
      () => processTask(task({ previews: [variant()] })),
      /incomplete/,
    );
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test('poison variant with zero successes on a media without dimensions → the measured dimensions are recorded, and processTask THROWS', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const pipeline: Pipeline = {
      variantSteps: [
        async () => {
          throw new Error('poison');
        },
      ],
    };
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await assert.rejects(
      () => processTask(task({ previews: [variant()] })),
      (err: unknown) =>
        err instanceof ResizeGenerateError &&
        err.code === 'RESIZE_WORKER_INCOMPLETE',
    );
    assert.equal(uploads.length, 0);
    // The download measured the original: its dimensions are recorded, with no row.
    assert.deepEqual(appendCalls, [
      { mediaId: 'm1', previews: [], backfillDims: { width: 64, height: 48 } },
    ]);
  });

  test('partial success persists the good preview but throws so the task is retried', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const pipeline: Pipeline = {
      variantSteps: [
        async (img, { variant: v }) => {
          if (v.filters?.poison) {
            throw new Error('poison');
          }
          return img;
        },
      ],
    };
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await assert.rejects(
      () =>
        processTask(
          task({
            previews: [variant(), variant({ filters: { poison: true } })],
          }),
        ),
      (error: unknown) =>
        error instanceof ResizeGenerateError &&
        error.code === 'RESIZE_WORKER_INCOMPLETE' &&
        error.missing.includes('default:default:20x20:jpeg:poison:true'),
    );
    assert.equal(uploads.length, 1);
    assert.equal(appendCalls.length, 1);
    assert.equal(appendCalls[0].previews.length, 1);
    assert.equal(appendCalls[0].previews[0].filters, undefined);
  });

  test('the next delivery generates only variants still missing after partial persistence', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    let poison = true;
    const pipeline: Pipeline = {
      variantSteps: [
        async (img, { variant: v }) => {
          if (poison && v.filters?.retry) {
            throw new Error('temporary encoder failure');
          }
          return img;
        },
      ],
    };
    const media = mediaDoc();
    const mediaStore = fakeMedia({
      load: async () => media,
      appendPreviews: async (_mediaId, previews) => {
        media.previews = [...(media.previews ?? []), ...previews];
        return previews;
      },
    });
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    const queued = task({
      previews: [variant(), variant({ filters: { retry: true } })],
    });

    await assert.rejects(() => processTask(queued), /incomplete/);
    assert.equal(media.previews?.length, 1);
    assert.equal(uploads.length, 1);

    poison = false;
    await processTask(queued);
    assert.equal(media.previews?.length, 2);
    assert.equal(uploads.length, 2, 'ready identity was not uploaded again');
    assert.equal(
      new Set(
        media.previews?.map(
          (preview) =>
            `${preview.sizeKey}:${preview.format}:${JSON.stringify(preview.filters ?? {})}`,
        ),
      ).size,
      2,
    );
  });

  test('a variant that fails here is covered when a concurrent worker running the same task stored it', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    let loads = 0;
    const concurrent = {
      storageRef: { key: 'concurrent.jpg' },
      contentType: 'image/jpeg',
      sizeKey: '20x20',
      format: 'jpeg' as const,
    };
    // A fresh document per read: the first has no previews, later ones the other worker's row,
    // which is fresh.
    const mediaStore = fakeMedia({
      load: async () => {
        loads++;
        return stampFresh(
          mediaDoc({
            original: { width: 64, height: 48 },
            previews: loads >= 2 ? [{ ...concurrent }] : [],
          }),
        );
      },
    });
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: {
        default: {
          variantSteps: [
            async () => {
              throw new Error('encoder failure');
            },
          ],
        },
      },
    });
    // The re-read after rendering sees the other worker's row: the task is complete.
    await processTask(task({ previews: [variant()] }));
    assert.equal(uploads.length, 0);
    assert.equal(loads, 2);
  });

  test('deduplicates malformed task payloads by preview identity', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const media = mediaDoc();
    const mediaStore = fakeMedia({
      load: async () => media,
      appendPreviews: async (_mediaId, previews) => {
        media.previews = [...(media.previews ?? []), ...previews];
        return previews;
      },
    });
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant(),
          variant({ requestedWidth: 999, requestedHeight: 999 }),
        ],
      }),
    );
    assert.equal(uploads.length, 1);
    assert.equal(media.previews?.length, 1);
  });

  test('abort signal between variants stops launching new ones', async () => {
    installApp({ concurrency: 1 });
    const controller = new AbortController();
    const { storage, uploads } = makeStorage(redPng, () => controller.abort());
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(
      () =>
        processTask(
          task({
            previews: [
              variant({
                sizeKey: '10x10',
                requestedWidth: 10,
                requestedHeight: 10,
              }),
              variant({
                sizeKey: '11x11',
                requestedWidth: 11,
                requestedHeight: 11,
              }),
              variant({
                sizeKey: '12x12',
                requestedWidth: 12,
                requestedHeight: 12,
              }),
            ],
          }),
          { signal: controller.signal },
        ),
      /incomplete/,
    );
    assert.equal(uploads.length, 1); // aborted after the first, launched no more
  });

  test('concurrency=1 → variants run serially (no overlap)', async () => {
    installApp({ concurrency: 1 });
    const { storage } = makeStorage(redPng);
    let active = 0;
    let maxActive = 0;
    const pipeline: Pipeline = {
      variantSteps: [
        async (img) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
          return img;
        },
      ],
    };
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '10x10',
            requestedWidth: 10,
            requestedHeight: 10,
          }),
          variant({
            sizeKey: '11x11',
            requestedWidth: 11,
            requestedHeight: 11,
          }),
          variant({
            sizeKey: '12x12',
            requestedWidth: 12,
            requestedHeight: 12,
          }),
        ],
      }),
    );
    assert.equal(maxActive, 1);
  });

  test('concurrency=2 → up to two variants run at once', async () => {
    installApp({ concurrency: 2 });
    const { storage } = makeStorage(redPng);
    let active = 0;
    let maxActive = 0;
    // The first step waits for a second one to start (2 s at most), instead of holding for 5 ms:
    // on a loaded machine the second variant's decode could take longer than that, and the two
    // steps would never overlap. Then both keep running until a third starts (which a pool of two
    // never allows) or 500 ms pass, so a pool that allowed three would show it.
    let bothRunning!: () => void;
    const overlap = new Promise<void>((resolve) => {
      bothRunning = resolve;
    });
    let threeRunning!: () => void;
    const third = new Promise<void>((resolve) => {
      threeRunning = resolve;
    });
    const waitFor = async (event: Promise<void>, ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        event,
        new Promise((r) => {
          timer = setTimeout(r, ms);
        }),
      ]);
      clearTimeout(timer);
    };
    const pipeline: Pipeline = {
      variantSteps: [
        async (img) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (active === 2) {
            bothRunning();
          }
          if (active === 3) {
            threeRunning();
          }
          await waitFor(overlap, 2000);
          await waitFor(third, 500);
          active -= 1;
          return img;
        },
      ],
    };
    const { mediaStore } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { default: pipeline },
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '10x10',
            requestedWidth: 10,
            requestedHeight: 10,
          }),
          variant({
            sizeKey: '11x11',
            requestedWidth: 11,
            requestedHeight: 11,
          }),
          variant({
            sizeKey: '12x12',
            requestedWidth: 12,
            requestedHeight: 12,
          }),
        ],
      }),
    );
    assert.equal(maxActive, 2);
  });
});

// ---------------------------------------------------------------------------
// Eager mode — resizer.generate
// ---------------------------------------------------------------------------

describe('generate (eager)', () => {
  test('persists via appendPreviews by default', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(null); // load unused in eager mode
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const result = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
    });
    assert.equal(result.created.length, 1);
    assert.equal(result.failed, 0);
    assert.equal(uploads.length, 1);
    assert.equal(appendCalls.length, 1);
  });

  test('appends created onto media.previews so a same-request resolve sees them', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const media = mediaDoc();
    const { created } = await r.generate({
      media,
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
    });
    assert.equal(media.previews?.length, 1);
    assert.equal(media.previews?.[0], created[0]);
  });

  test('persist:false → returns previews without persisting (but still uploads)', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const media = mediaDoc();
    const { created } = await r.generate({
      media,
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
      persist: false,
    });
    assert.equal(created.length, 1);
    assert.equal(media.previews?.length ?? 0, 0);
    assert.equal(uploads.length, 1);
    assert.equal(appendCalls.length, 0);
  });

  test('skip-existing → idempotent re-run generates nothing', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const existing = {
      sizeKey: '20x20',
      format: 'jpeg',
      storageRef: { key: 'e' },
      contentType: 'image/jpeg',
    } as unknown as Preview;
    const { mediaStore, appendCalls } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const result = await r.generate({
      media: stampFresh(
        mediaDoc({ original: { width: 64, height: 48 }, previews: [existing] }),
        { config: r.config },
      ),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
    });
    assert.deepEqual(result.created, []);
    assert.equal(result.failed, 0);
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test('throws a named error when media has neither id nor _id (host-facing)', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: {
            original: {
              storageRef: { key: 'uploads/o' },
              contentType: 'image/jpeg',
            },
          },
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
        }),
      /media has neither/,
    );
  });

  test('SVG original → eager JPEG/WebP/AVIF previews', async () => {
    installApp();
    const { storage, uploads } = makeStorage(smallSvg);
    const { mediaStore, appendCalls } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const result = await r.generate({
      media: mediaDoc({
        original: {
          storageRef: { key: 'uploads/x.svg' },
          contentType: 'image/svg+xml',
        },
      }),
      sizes: [{ width: 80, height: 80 }],
      formats: ['jpeg', 'webp', 'avif'],
    });
    assert.equal(result.created.length, 3);
    assert.equal(result.failed, 0);
    assert.equal(uploads.length, 3);
    assert.deepEqual(
      new Set(uploads.map((upload) => upload.contentType)),
      new Set(['image/jpeg', 'image/webp', 'image/avif']),
    );
    for (const upload of uploads) {
      const metadata = await sharp(upload.body).metadata();
      assert.equal(metadata.width, 80);
      assert.equal(metadata.height, 80);
      assert.notEqual(metadata.format, 'svg');
    }
    assert.equal(appendCalls.length, 1);
  });

  test('SVG fit keeps the original size when a cover sibling needs high density', async () => {
    installApp();
    const { storage, uploads } = makeStorage(smallSvg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const result = await r.generate({
      media: mediaDoc({
        original: { storageRef: { key: 'uploads/x.svg' }, format: 'svg' },
      }),
      sizes: [{ width: 200, height: 200 }, { fit: true }],
      formats: ['webp'],
    });
    assert.equal(result.created.length, 2);
    const byKey = new Map(
      result.created.map((preview) => [preview.sizeKey, preview]),
    );
    const cover = uploads.find(
      (upload) =>
        upload.key ===
        (byKey.get('200x200')?.storageRef as { key: string })?.key,
    );
    const fit = uploads.find(
      (upload) =>
        upload.key === (byKey.get('fit')?.storageRef as { key: string })?.key,
    );
    assert.ok(cover);
    assert.ok(fit);
    assert.equal((await sharp(cover.body).metadata()).width, 200);
    assert.equal((await sharp(fit.body).metadata()).width, 8);
  });

  test('SVG rasterization never loads external file, URL or CSS references', async (t) => {
    installApp();
    const dir = await mkdtemp(join(tmpdir(), 'resize-svg-refs-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const redPath = join(dir, 'red.png');
    await writeFile(redPath, redPng);
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(redPng);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const remote = `http://127.0.0.1:${port}/red.png`;
    // A green canvas covered by red external images: any loaded reference turns pixels red.
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="8" height="8">
        <style>@import url("http://127.0.0.1:${port}/x.css");</style>
        <rect width="8" height="8" fill="#00ff00"/>
        <image href="file://${redPath}" width="8" height="8"/>
        <image href="red.png" width="8" height="8"/>
        <image href="${remote}" width="8" height="8"/>
        <image xlink:href="${remote}" width="8" height="8"/>
        <use href="file://${redPath}#x"/>
      </svg>`,
    );
    const { storage, uploads } = makeStorage(svg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const result = await r.generate({
      media: mediaDoc({
        original: { storageRef: { key: 'uploads/x.svg' }, format: 'svg' },
      }),
      sizes: [{ width: 32, height: 32 }],
      formats: ['jpeg'],
    });
    assert.equal(result.created.length, 1);
    assert.equal(requests, 0);
    const { data, info } = await sharp(uploads[0].body)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const center = (16 * info.width + 16) * info.channels;
    assert.ok(data[center] < 60, `red channel ${data[center]}`);
    assert.ok(data[center + 1] > 200, `green channel ${data[center + 1]}`);
  });

  test('no original → ResizeNoOriginalError', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: { id: 'm1' },
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeNoOriginalError);
        assert.equal(err.mediaId, 'm1');
        return true;
      },
    );
  });

  test('a lean document whose original and previews are null → ResizeNoOriginalError (null fields)', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: { id: 'm1', original: null, previews: null },
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeNoOriginalError);
        assert.equal(err.code, 'RESIZE_NO_ORIGINAL');
        assert.equal(err.mediaId, 'm1');
        return true;
      },
    );
  });

  test('eager generation passes a falsy scalar original and persists a falsy preview ref', async () => {
    installApp();
    const refs: unknown[] = [];
    const storage: ResizeStorage = {
      download: async (ref) => {
        refs.push(ref);
        return redPng;
      },
      upload: async () => false,
      publicUrl: () => '/preview',
    };
    const r = new FrameworkResizer({ storage });
    const result = await r.generate({
      media: { id: 'scalar', original: { storageRef: 0 } },
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
      persist: false,
    });
    assert.deepEqual(refs, [0]);
    assert.equal(result.created[0]?.storageRef, false);
  });

  test('rejects a nullish preview ref instead of appending it', async () => {
    installApp();
    const storage: ResizeStorage = {
      download: async () => redPng,
      upload: async () => null,
      publicUrl: () => '/preview',
    };
    const r = new FrameworkResizer({ storage });
    await assert.rejects(
      () =>
        r.generate({
          media: { id: 'bad-ref', original: { storageRef: 0 } },
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
          persist: false,
        }),
      (error: unknown) => error instanceof ResizeGenerateError,
    );
  });

  test('truthy but unpersisted original object → ResizeNoOriginalError before download', async () => {
    installApp();
    let downloadCalls = 0;
    const { mediaStore } = makeMediaStore(null);
    const storage: ResizeStorage = {
      download: async () => {
        downloadCalls += 1;
        return redPng;
      },
      upload: async () => ({ key: 'unused' }),
      publicUrl: () => '',
    };
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: {
            id: 'm1',
            // A hydrated document reads a never-set original as {}: MediaInput admits it.
            original: {},
          },
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeNoOriginalError);
        assert.equal(err.code, 'RESIZE_NO_ORIGINAL');
        assert.equal(err.mediaId, 'm1');
        return true;
      },
    );
    assert.equal(downloadCalls, 0);
  });

  test('every requested variant fails → ResizeGenerateError', async () => {
    installApp();
    const { mediaStore } = makeMediaStore(null);
    const storage: ResizeStorage = {
      download: async () => redPng,
      upload: async () => {
        throw new Error('upload down');
      },
      publicUrl: () => '',
    };
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeGenerateError);
        assert.equal(err.failed, 1);
        assert.equal(err.requested, 1);
        return true;
      },
    );
  });

  test('partial failure: no throw, failed > 0, created has the successes', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(null);
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: {
        default: {
          variantSteps: [
            async (img, { variant }) => {
              if (variant.format === 'webp') {
                throw new Error('webp boom');
              }
              return img;
            },
          ],
        },
      },
    });
    const result = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg', 'webp'],
    });
    assert.equal(result.created.length, 1);
    assert.equal(result.created[0].format, 'jpeg');
    assert.equal(result.failed, 1);
    assert.equal(appendCalls.length, 1);
  });

  test('real ctx reaches beforeSteps and variantSteps', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    let beforeMarker: unknown;
    let variantMarker: unknown;
    const pipeline: Pipeline = {
      beforeSteps: [
        async (raster, { ctx }) => {
          beforeMarker = ctx.marker;
          return raster;
        },
      ],
      variantSteps: [
        async (img, { ctx }) => {
          variantMarker = ctx.marker;
          return img;
        },
      ],
    };
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: { photo: pipeline },
    });
    await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
      pipeline: 'photo',
      ctx: { marker: 'from-request' },
    });
    assert.equal(beforeMarker, 'from-request');
    assert.equal(variantMarker, 'from-request');
  });
});

// ---------------------------------------------------------------------------
// Pipelines: an unregistered name never renders
// ---------------------------------------------------------------------------

describe('unknown pipeline', () => {
  function countingStorage(fixture: Buffer) {
    const base = makeStorage(fixture);
    let downloads = 0;
    const storage: ResizeStorage = Object.assign({}, base.storage, {
      download: async () => {
        downloads += 1;
        return fixture;
      },
    });
    return { storage, uploads: base.uploads, downloads: () => downloads };
  }

  const isUnknownPipeline = (err: unknown) =>
    err instanceof ResizeSetupError &&
    err.code === 'RESIZE_PIPELINE_UNKNOWN' &&
    err.message.includes("'watermark-v2'");

  test('a queued task for an unregistered pipeline fails before download; nothing is stored', async () => {
    installApp();
    const { storage, uploads, downloads } = countingStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { watermark: {} },
    });
    await assert.rejects(
      () =>
        processTask(task({ pipeline: 'watermark-v2', previews: [variant()] })),
      isUnknownPipeline,
    );
    assert.equal(downloads(), 0);
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test('generate() with an unregistered pipeline throws before download', async () => {
    installApp();
    const { storage, uploads, downloads } = countingStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
          pipeline: 'watermark-v2',
        }),
      isUnknownPipeline,
    );
    assert.equal(downloads(), 0);
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test("'default' renders without being registered", async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: {},
    });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
    });
    assert.equal(created.length, 1);
    assert.equal(uploads.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Animated sources (config.animated)
// ---------------------------------------------------------------------------

describe('animated sources', () => {
  const formats = ['webp', 'gif', 'avif', 'jpeg', 'png'];
  const widthOnly = (format: string) =>
    variant({
      sizeKey: '10w',
      format,
      requestedWidth: 10,
      requestedHeight: undefined,
    });

  async function framesOf(body: Buffer) {
    const meta = await sharp(body, { animated: true }).metadata();
    return {
      pages: meta.pages ?? 1,
      frameHeight: meta.pageHeight ?? meta.height,
    };
  }

  async function pixelAt(body: Buffer, left: number, top: number) {
    return [
      ...(await sharp(body)
        .removeAlpha()
        .extract({ left, top, width: 1, height: 1 })
        .raw()
        .toBuffer()),
    ];
  }

  const topLeftPixel = (body: Buffer) => pixelAt(body, 0, 0);

  test('a 3-frame GIF: webp and gif keep every frame, other formats get the first frame', async () => {
    installApp({
      animated: true,
      encode: { formats: { gif: {}, png: {} } },
    });
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(task({ previews: formats.map(widthOnly) }));

    assert.equal(uploads.length, formats.length);
    const bodies = new Map(uploads.map((u) => [u.key, u.body]));
    const expectedPages: Record<string, number> = {
      webp: 3,
      gif: 3,
      avif: 1,
      jpeg: 1,
      png: 1,
    };
    for (const row of appendCalls[0].previews) {
      const { format } = row;
      const body = bodies.get((row.storageRef as { key: string }).key);
      assert.ok(body, `${format} uploaded`);
      const { pages, frameHeight } = await framesOf(body);
      assert.equal(pages, expectedPages[format], `${format} pages`);
      assert.equal(frameHeight, 10, `${format} frame height`);
      // Per-frame size recorded, not the height of all frames stacked.
      assert.equal(row.actualWidth, 10, `${format} actualWidth`);
      assert.equal(row.actualHeight, 10, `${format} actualHeight`);
      if (expectedPages[format] === 1) {
        const [r, g, b] = await topLeftPixel(body);
        assert.ok(
          r > 200 && g < 60 && b < 60,
          `${format} is the first (red) frame`,
        );
      }
    }
    assert.deepEqual(
      appendCalls[0].previews.map((p) => p.format).sort(),
      [...formats].sort(),
    );
  });

  test('an animation above limits.animationFrames keeps only the first frames', async () => {
    installApp({ animated: true, limits: { animationFrames: 2 } });
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({ previews: [widthOnly('webp'), variant({ format: 'webp' })] }),
    );
    assert.equal(uploads.length, 2);
    for (const upload of uploads) {
      assert.equal((await framesOf(upload.body)).pages, 2);
    }
    const cover = appendCalls[0].previews.find((p) => p.sizeKey === '20x20');
    assert.equal(cover?.actualWidth, 20);
    assert.equal(cover?.actualHeight, 20);
  });

  test('animated: false (default) decodes only the first frame', async () => {
    installApp();
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 10 }],
      formats: ['webp'],
    });
    assert.deepEqual(await framesOf(uploads[0].body), {
      pages: 1,
      frameHeight: 10,
    });
  });

  test('an animation with an EXIF orientation renders upright from its first frame', async () => {
    // libvips cannot rotate a multi-page image, so orientation wins over the animation.
    installApp({ animated: true });
    const { storage, uploads } = makeStorage(orientedAnimatedWebp);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ fit: true }],
      formats: ['webp'],
    });
    assert.equal(failed, 0);
    assert.equal(created[0].actualWidth, 10);
    assert.equal(created[0].actualHeight, 20);
    assert.deepEqual(await framesOf(uploads[0].body), {
      pages: 1,
      frameHeight: 20,
    });
  });

  test('a pipeline with variantSteps renders the first frame, so a watermark lands on every output', async () => {
    installApp({ animated: true, encode: { formats: { gif: {} } } });
    const mark = await sharp({
      create: { width: 6, height: 6, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: {
        default: {
          variantSteps: [
            async (r) =>
              sharpToRaster(
                rasterToSharp(r).composite([
                  { input: mark, gravity: 'southeast' },
                ]),
              ),
          ],
        },
      },
    });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['webp', 'gif'],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 2);
    for (const upload of uploads) {
      assert.deepEqual(await framesOf(upload.body), {
        pages: 1,
        frameHeight: 20,
      });
      const [r0, g0, b0] = await topLeftPixel(upload.body);
      assert.ok(r0 > 200 && g0 < 60 && b0 < 60, 'the first (red) frame');
      const [r1, g1, b1] = await pixelAt(upload.body, 18, 18);
      assert.ok(r1 > 200 && g1 > 200 && b1 > 200, 'the overlay is present');
    }
  });

  test('limits.sourcePixels counts frames only when an output is animated', async () => {
    // 20×20 frames: one frame (400 px) fits 800, all three (1200 px) do not.
    installApp({ animated: true, limits: { sourcePixels: 800 } });
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 10 }],
      formats: ['jpeg', 'avif'],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 2);
    for (const upload of uploads) {
      assert.equal((await framesOf(upload.body)).pages, 1);
    }
  });

  test('an animation over limits.sourcePixels is shortened to the frames that fit', async () => {
    installApp({ animated: true, limits: { sourcePixels: 800 } });
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 10 }],
      formats: ['webp'],
    });
    assert.equal(failed, 0);
    assert.equal(created[0].actualHeight, 10);
    assert.deepEqual(await framesOf(uploads[0].body), {
      pages: 2,
      frameHeight: 10,
    });
  });

  test('an animated preview larger than the source keeps only the frames that fit the budget at its size', async () => {
    // The source's three 20×20 frames (1200 px) fit 1300, but at 25×25 (625 px a frame) only two do.
    installApp({ animated: true, limits: { sourcePixels: 1300 } });
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 25 }],
      formats: ['webp'],
    });
    assert.equal(failed, 0);
    assert.equal(created[0].actualWidth, 25);
    assert.equal(created[0].actualHeight, 25);
    assert.deepEqual(await framesOf(uploads[0].body), {
      pages: Math.floor(1300 / (25 * 25)),
      frameHeight: 25,
    });
  });

  test('a stored animation over limits.inputPixels renders a still from its first frame and an animation from the frames that fit', async () => {
    // One 20×20 frame (400 px) fits 800; the three stacked (1200 px) do not.
    installApp({ animated: true, limits: { inputPixels: 800 } });
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const still = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 10 }],
      formats: ['jpeg'],
    });
    assert.equal(still.failed, 0);
    assert.equal(still.created[0].actualWidth, 10);
    assert.equal((await framesOf(uploads[0].body)).pages, 1);

    const animated = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 10 }],
      formats: ['webp'],
    });
    assert.equal(animated.failed, 0);
    assert.deepEqual(await framesOf(uploads[1].body), {
      pages: 2,
      frameHeight: 10,
    });
  });

  test('a single animation frame over limits.sourcePixels is still refused', async () => {
    installApp({ animated: true, limits: { sourcePixels: 300 } });
    const { storage, uploads } = makeStorage(animatedGif);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 10 }],
          formats: ['webp'],
        }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SOURCE_TOO_LARGE' &&
        err.retryable === false,
    );
    assert.equal(uploads.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Cover sizes: the derived side, fractional sizes
// ---------------------------------------------------------------------------

describe('cover sizes', () => {
  test('width-only on a 1×100 source: the derived height is cropped to limits.resultDimension', async () => {
    installApp({ limits: { resultDimension: 200 } });
    const { storage, uploads } = makeStorage(tallPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '100w',
            requestedWidth: 100,
            requestedHeight: undefined,
          }),
        ],
      }),
    );
    const meta = await sharp(uploads[0].body).metadata();
    assert.deepEqual([meta.width, meta.height], [100, 200]);
    assert.equal(appendCalls[0].previews[0].actualWidth, 100);
    assert.equal(appendCalls[0].previews[0].actualHeight, 200);
  });

  test('height-only on a 100×1 source: the derived width is cropped to limits.resultDimension', async () => {
    installApp({ limits: { resultDimension: 200 } });
    const { storage, uploads } = makeStorage(widePng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes: [{ height: 100 }],
      formats: ['jpeg'],
    });
    const meta = await sharp(uploads[0].body).metadata();
    assert.deepEqual([meta.width, meta.height], [200, 100]);
    assert.equal(created[0].sizeKey, '100h');
  });

  test('width-only within the cap keeps the source aspect ratio', async () => {
    installApp();
    const { storage } = makeStorage(redPng); // 64×48
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 32 }],
      formats: ['jpeg'],
    });
    assert.equal(created[0].actualWidth, 32);
    assert.equal(created[0].actualHeight, 24);
  });

  test('a fractional size generates through generate()', async () => {
    installApp();
    const { storage } = makeStorage(bigPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 300.5, height: 200 }],
      formats: ['jpeg'],
    });
    assert.equal(failed, 0);
    assert.equal(created[0].sizeKey, '301x200');
    assert.equal(created[0].actualWidth, 301);
    assert.equal(created[0].actualHeight, 200);
  });

  test('a fractional size generates through the queued path', async () => {
    installApp();
    const { storage } = makeStorage(bigPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    const size = { width: 300.5, height: 200 };
    await processTask(
      task({ previews: [toMissingPreview(size, getSizeKey(size), 'jpeg')] }),
    );
    const row = appendCalls[0].previews[0];
    assert.equal(row.sizeKey, '301x200');
    assert.equal(row.actualWidth, 301);
    assert.equal(row.actualHeight, 200);
  });

  test('an old task payload with fractional dimensions is rounded before sharp', async () => {
    installApp();
    const { storage } = makeStorage(bigPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant({
            sizeKey: '301x200',
            requestedWidth: 300.5,
            requestedHeight: 199.8,
          }),
        ],
      }),
    );
    const row = appendCalls[0].previews[0];
    assert.equal(row.actualWidth, 301);
    assert.equal(row.actualHeight, 200);
    assert.equal(row.requestedWidth, 301);
    assert.equal(row.requestedHeight, 200);
  });

  test('fit on an extreme aspect ratio keeps each side at least 1 pixel', async () => {
    installApp();
    // 1×5000 into the 2000×1200 box: scale 0.24 rounds the width to 0.
    const needle = await sharp({
      create: { width: 1, height: 5000, channels: 3, background: '#808080' },
    })
      .png()
      .toBuffer();
    const { storage } = makeStorage(needle);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ fit: true }],
      formats: ['jpeg'],
    });
    assert.equal(failed, 0);
    assert.equal(created[0].actualWidth, 1);
    assert.equal(created[0].actualHeight, 1200);
  });
});

// ---------------------------------------------------------------------------
// Per-call formats must be configured encoders
// ---------------------------------------------------------------------------

describe('unconfigured formats', () => {
  test('generate() rejects formats without an encode.formats entry before any work', async () => {
    installApp();
    let downloads = 0;
    const base = makeStorage(alphaPng);
    const storage: ResizeStorage = Object.assign({}, base.storage, {
      download: async () => {
        downloads += 1;
        return alphaPng;
      },
    });
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg', 'jpg', 'raw', 'toString'],
        }),
      (err: unknown) => {
        // A wrong per-call argument is a wiring error at the call site, not a boot-time config.
        assert.ok(err instanceof ResizeSetupError);
        assert.equal(err.code, 'RESIZE_FORMAT_NOT_CONFIGURED');
        assert.match(err.message, /\[jpg, raw, toString\]/);
        return true;
      },
    );
    assert.equal(downloads, 0);
    assert.equal(base.uploads.length, 0);
  });

  test('a queued variant with an unconfigured format fails alone and is logged', async () => {
    const { logs } = installApp();
    const { storage, uploads } = makeStorage(alphaPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(
      () =>
        processTask(
          task({ previews: [variant(), variant({ format: 'jpg' })] }),
        ),
      (err: unknown) =>
        err instanceof ResizeGenerateError &&
        err.missing.includes('default:default:20x20:jpg:none'),
    );
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].contentType, 'image/jpeg');
    assert.deepEqual(
      appendCalls[0].previews.map((p) => p.format),
      ['jpeg'],
    );
    assert.ok(
      logs.warn.some(
        (entry) =>
          entry[1] instanceof ResizeSetupError &&
          entry[1].code === 'RESIZE_FORMAT_NOT_CONFIGURED',
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// EXIF orientation: no lossy re-encode of the original
// ---------------------------------------------------------------------------

describe('EXIF orientation quality', () => {
  const sizes = [{ width: 100, height: 120 }, { fit: true }, { width: 100 }];

  /**
   * Generate PNG (lossless) previews and score each against a full-decode reference: the upright
   * source decoded at its own size, then resized as the plan does (cover for 100x120, fill for
   * fit and 100w, sharpened except fit) to the preview's size.
   */
  async function score(source: Buffer, pipeline?: Pipeline) {
    resetResizerForTests();
    resetAppInstance();
    installApp({ encode: { formats: { png: {} } } });
    const { storage, uploads } = makeStorage(source);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      ...(pipeline ? { pipelines: { default: pipeline } } : {}),
    });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes,
      formats: ['png'],
    });
    const full = await sharp(source)
      .rotate()
      .toColorspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    const scores = new Map<string, { dims: string; psnr: number }>();
    for (const preview of created) {
      const body = uploads.find(
        (u) => u.key === (preview.storageRef as { key: string }).key,
      )?.body as Buffer;
      const out = await sharp(body).metadata();
      let reference = sharp(full.data, {
        raw: {
          width: full.info.width,
          height: full.info.height,
          channels: full.info.channels,
        },
      })
        .resize(out.width, out.height, {
          fit: preview.sizeKey === '100x120' ? 'cover' : 'fill',
          position: 'center',
        })
        .toColorspace('srgb');
      if (!preview.fit) {
        reference = reference.sharpen();
      }
      scores.set(preview.sizeKey, {
        dims: `${out.width}x${out.height}`,
        psnr: await psnr(body, await reference.png().toBuffer()),
      });
    }
    return scores;
  }

  test('orientations 6 and 1 without beforeSteps: display-oriented sizes, and every preview matches the full decode', async () => {
    const rotated = await score(await texturedJpeg(6));
    const upright = await score(await texturedJpeg(1));
    assert.deepEqual(
      [...rotated].map(([key, s]) => `${key}=${s.dims}`).sort(),
      ['100w=100x150', '100x120=100x120', 'fit=200x300'],
    );
    assert.deepEqual(
      [...upright].map(([key, s]) => `${key}=${s.dims}`).sort(),
      ['100w=100x67', '100x120=100x120', 'fit=300x200'],
    );
    for (const [orientation, scores] of [
      [6, rotated],
      [1, upright],
    ] as const) {
      assert.equal(scores.size, 3);
      for (const [key, { psnr: db }] of scores) {
        assert.ok(
          db >= 50,
          `orientation ${orientation}, ${key}: ${db.toFixed(2)} dB vs the full decode`,
        );
      }
    }
  });

  test('orientation 6 with beforeSteps: the steps see upright pixels and nothing is re-encoded', async () => {
    let seen: { width?: number; height?: number } = {};
    const scores = await score(await texturedJpeg(6), {
      beforeSteps: [
        (raster) => {
          seen = { width: raster.info.width, height: raster.info.height };
          return raster;
        },
      ],
    });
    assert.deepEqual(seen, { width: 200, height: 300 });
    assert.deepEqual([...scores].map(([key, s]) => `${key}=${s.dims}`).sort(), [
      '100w=100x150',
      '100x120=100x120',
      'fit=200x300',
    ]);
    for (const [key, { psnr: db }] of scores) {
      // A default-quality JPEG round trip of this texture scores about 35 dB.
      assert.ok(db >= 50, `${key}: ${db.toFixed(2)} dB vs the full decode`);
    }
  });
});

// ---------------------------------------------------------------------------
// SVG rasterization stays within librsvg's side limit
// ---------------------------------------------------------------------------

describe('SVG raster size', () => {
  test('an already stored unrasterizable SVG fails before spawning the renderer or running steps', async () => {
    installApp();
    const needleSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="100000"><rect width="1" height="100000" fill="red"/></svg>',
    );
    const { storage, uploads } = makeStorage(needleSvg);
    const { mediaStore } = makeMediaStore(null);
    let steps = 0;
    const renders = countRenders();
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: {
        default: {
          beforeSteps: [
            async (buf) => {
              steps += 1;
              return buf;
            },
          ],
        },
      },
    });
    await assert.rejects(
      r.generate({
        media: mediaDoc({
          original: { storageRef: { key: 'uploads/x.svg' }, format: 'svg' },
        }),
        sizes: [{ fit: true }, { width: 300, height: 300 }],
        formats: ['jpeg'],
      }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_DIMENSIONS_UNSUPPORTED' &&
        err.retryable === false,
    );
    assert.equal(renders(), 0);
    assert.equal(steps, 0);
    assert.equal(uploads.length, 0);
  });

  test('a 1×5000 SVG renders cover and fit variants', async () => {
    installApp();
    const { storage } = makeStorage(tallSvg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc({
        original: { storageRef: { key: 'uploads/x.svg' }, format: 'svg' },
      }),
      sizes: [{ width: 300, height: 300 }, { fit: true }],
      formats: ['jpeg'],
    });
    assert.equal(failed, 0);
    const dims = Object.fromEntries(
      created.map((p) => [p.sizeKey, `${p.actualWidth}x${p.actualHeight}`]),
    );
    assert.deepEqual(dims, { '300x300': '300x300', fit: '1x1200' });
  });

  test('an SVG wider than the side limit keeps its exact fit size', async () => {
    // 40000 px wide at 72 dpi: the cover decode drops below 72 dpi, fit must not.
    installApp();
    const wideSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="40000" height="300"><rect width="40000" height="300" fill="red"/></svg>',
    );
    const { storage } = makeStorage(wideSvg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc({
        original: { storageRef: { key: 'uploads/x.svg' }, format: 'svg' },
      }),
      sizes: [{ fit: true }, { width: 300, height: 300 }, { height: 25 }],
      formats: ['jpeg'],
    });
    assert.equal(failed, 0);
    const dims = Object.fromEntries(
      created.map((p) => [p.sizeKey, `${p.actualWidth}x${p.actualHeight}`]),
    );
    // 25 × 40000 / 300 = 3333.3: exact although the pixel limit allows only a coarse size read.
    assert.deepEqual(dims, {
      fit: '2000x15',
      '300x300': '300x300',
      '25h': '3333x25',
    });
  });

  test('a 1×40000 SVG renders its fit variant (no 72 dpi decode over the side limit)', async () => {
    installApp();
    const needleSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="40000"><rect width="1" height="40000" fill="red"/></svg>',
    );
    const { storage } = makeStorage(needleSvg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc({
        original: { storageRef: { key: 'uploads/x.svg' }, format: 'svg' },
      }),
      sizes: [{ fit: true }, { width: 300, height: 300 }],
      formats: ['jpeg'],
    });
    assert.equal(failed, 0);
    const dims = Object.fromEntries(
      created.map((p) => [p.sizeKey, `${p.actualWidth}x${p.actualHeight}`]),
    );
    assert.deepEqual(dims, { fit: '1x1200', '300x300': '300x300' });
  });
});

// ---------------------------------------------------------------------------
// A failed persist names what was uploaded
// ---------------------------------------------------------------------------

describe('persist failure', () => {
  test('logs the uploaded but unrecorded storage refs, then rethrows', async () => {
    const { logs } = installApp();
    const { storage, uploads } = makeStorage(redPng);
    const dbDown = new Error('db down');
    const mediaStore = fakeMedia({
      appendPreviews: async () => {
        throw dbDown;
      },
    });
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg', 'webp'],
        }),
      (err: unknown) => err === dbDown,
    );
    assert.equal(uploads.length, 2);
    const entry = logs.error.find((l) => l[1] === dbDown);
    assert.ok(entry, 'the persist failure is logged');
    for (const upload of uploads) {
      assert.ok(
        String(entry[0]).includes(upload.key),
        `${upload.key} is named in the log`,
      );
    }
  });

  /** A media store that stores the first preview, then fails (a write of one row at a time). */
  function failsAfterFirst(reload: () => Promise<MediaLike | null>) {
    const media = mediaDoc();
    const dbDown = new Error('db down after one row');
    const mediaStore = fakeMedia({
      load: reload,
      appendPreviews: async (_mediaId, previews) => {
        media.previews = [previews[0]];
        throw dbDown;
      },
    });
    return { mediaStore, media, dbDown };
  }

  test('a write that stopped part-way names only the uploads that are not stored', async () => {
    const { logs } = installApp();
    const { storage, uploads } = makeStorage(redPng);
    const state: { media?: MediaLike } = {};
    const { mediaStore, media, dbDown } = failsAfterFirst(
      async () => state.media ?? null,
    );
    state.media = media;
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg', 'webp'],
        }),
      (err: unknown) => err === dbDown,
    );
    const entry = logs.error.find((l) => l[1] === dbDown);
    assert.ok(entry);
    const storedRef = media.previews?.[0]?.storageRef as
      | { key: string }
      | undefined;
    assert.ok(storedRef, 'the first row was stored');
    const storedKey = storedRef.key;
    const unstored = uploads.filter((u) => u.key !== storedKey);
    assert.equal(unstored.length, 1);
    assert.ok(String(entry[0]).includes(unstored[0].key), 'unstored is named');
    assert.ok(
      !String(entry[0]).includes(storedKey),
      'a stored row is never offered for deletion',
    );
  });

  test('a failing reload after a failed write names every upload', async () => {
    const { logs } = installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore, dbDown } = failsAfterFirst(async () => {
      throw new Error('reload failed too');
    });
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg', 'webp'],
        }),
      (err: unknown) => err === dbDown,
    );
    const entry = logs.error.find((l) => l[1] === dbDown);
    assert.ok(entry);
    for (const upload of uploads) {
      assert.ok(String(entry[0]).includes(upload.key), upload.key);
    }
  });

  test('a MediaStore whose appendPreviews resolves undefined fails loudly', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const fired: Preview[] = [];
    const r = new FrameworkResizer({
      storage,
      media: fakeMedia({
        appendPreviews: async () => undefined as unknown as Preview[],
      }),
      hooks: {
        onPreviewGenerated: (preview) => {
          fired.push(preview);
        },
      },
    });
    await assert.rejects(
      () =>
        r.generate({
          media: mediaDoc(),
          sizes: [{ width: 20, height: 20 }],
          formats: ['jpeg'],
        }),
      (e: unknown) =>
        e instanceof ResizeSetupError &&
        e.code === 'RESIZE_MEDIA_APPEND_RESULT_INVALID' &&
        /must resolve with the previews it stored/.test(e.message),
    );
    assert.deepEqual(fired, [], 'no observer ran');
  });
});

// ---------------------------------------------------------------------------
// SVG: rendered once per task, in a child process with a hard time limit
// ---------------------------------------------------------------------------

describe('SVG rendering', () => {
  const svgDoc = () =>
    mediaDoc({
      original: { storageRef: { key: 'uploads/x.svg' }, format: 'svg' },
    });

  /** True while a process with `pid` exists (signal 0 only checks). */
  function isRunning(pid: number | undefined): boolean {
    if (pid === undefined) {
      return false;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test('eager: one render however many sizes and formats are requested', async () => {
    installApp();
    const renders = countRenders();
    const { storage, uploads } = makeStorage(smallSvg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: svgDoc(),
      sizes: [{ width: 200, height: 200 }, { width: 50 }, { fit: true }],
      formats: ['jpeg', 'webp', 'avif'],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 9);
    assert.equal(uploads.length, 9);
    assert.equal(renders(), 1);
  });

  test('queued: one render per task', async () => {
    installApp();
    const renders = countRenders();
    const { storage, uploads } = makeStorage(smallSvg);
    const { mediaStore, appendCalls } = makeMediaStore(svgDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({
        previews: [
          variant(),
          variant({ format: 'webp' }),
          variant({
            sizeKey: '40w',
            requestedWidth: 40,
            requestedHeight: undefined,
          }),
          fitVariant,
        ],
      }),
    );
    assert.equal(uploads.length, 4);
    assert.equal(appendCalls[0].previews.length, 4);
    assert.equal(renders(), 1);
  });

  test('eager: a render over limits.processingTimeoutSeconds is killed (RESIZE_SVG_RENDER_TIMEOUT)', {
    timeout: 8000,
  }, async () => {
    installApp({ limits: { processingTimeoutSeconds: 1 } });
    const spawn = mock.method(childProcess, 'spawn');
    const { storage, uploads } = makeStorage(heavySvg);
    const { mediaStore, appendCalls } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const started = Date.now();
    await assert.rejects(
      () =>
        r.generate({
          media: svgDoc(),
          sizes: [{ width: 300, height: 300 }, { fit: true }],
          formats: ['jpeg', 'webp'],
        }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_RENDER_TIMEOUT' &&
        err.mediaId === 'm1' &&
        err.retryable === false,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3500, `settled after ${elapsed} ms`);
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(
      isRunning((spawn.mock.calls[0].result as { pid?: number }).pid),
      false,
    );
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  test('queued: a render over the time limit fails the task (RESIZE_SVG_RENDER_TIMEOUT); nothing is stored', {
    timeout: 8000,
  }, async () => {
    installApp({ limits: { processingTimeoutSeconds: 1 } });
    const { storage, uploads } = makeStorage(heavySvg);
    const { mediaStore, appendCalls } = makeMediaStore(svgDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(
      () => processTask(task({ previews: [variant(), fitVariant] })),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_RENDER_TIMEOUT' &&
        err.retryable === false,
    );
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });

  /** Red, green and blue of the pixel at x, y. */
  async function rgbAt(body: Buffer, x: number, y: number) {
    return [
      ...(await sharp(body)
        .removeAlpha()
        .extract({ left: x, top: y, width: 1, height: 1 })
        .raw()
        .toBuffer()),
    ];
  }
  const isRed = ([r, g, b]: number[]) => r > 200 && g < 60 && b < 60;
  const isBlue = ([r, g, b]: number[]) => b > 200 && r < 60 && g < 60;

  test('beforeSteps receive the rendered SVG pixels: one render, and a large size stays sharp', async () => {
    installApp({ encode: { formats: { png: {} } } });
    const renders = countRenders();
    // Left half red, right half blue. A 2000 px preview upscaled from the 20×10 natural size
    // would blur the edge over about 100 px.
    const { storage, uploads } = makeStorage(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="10" height="10" fill="red"/><rect x="10" width="10" height="10" fill="blue"/></svg>',
      ),
    );
    const { mediaStore } = makeMediaStore(null);
    const seen: Array<{
      width: number;
      channels: number;
      sourceFormat: string;
      scale: number;
    }> = [];
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: {
        default: {
          beforeSteps: [
            // The step gets pixels, never SVG markup it could render in-process.
            (raster, { source, scale }) => {
              seen.push({
                width: raster.info.width,
                channels: raster.info.channels,
                sourceFormat: source.format,
                scale,
              });
              return raster;
            },
          ],
        },
      },
    });
    const { created, failed } = await r.generate({
      media: svgDoc(),
      sizes: [{ width: 2000 }],
      formats: ['png'],
    });
    assert.equal(failed, 0);
    assert.equal(renders(), 1);
    assert.deepEqual(seen, [
      { width: 2000, channels: 4, sourceFormat: 'svg', scale: 100 },
    ]);
    assert.deepEqual(
      [created[0].actualWidth, created[0].actualHeight],
      [2000, 1000],
    );
    assert.ok(isRed(await rgbAt(uploads[0].body, 990, 500)), 'sharp edge');
    assert.ok(isBlue(await rgbAt(uploads[0].body, 1010, 500)), 'sharp edge');
  });

  test('a derived side over the cap is cropped, even when the SVG size rounds it under', async () => {
    // 1000×0.6 reports as 1000×1: at height 5 the real width is 8333, over the cap of 5000, so
    // the preview is a 5000×5 crop of the middle, not the whole SVG squeezed into 5000×5.
    installApp({ encode: { formats: { png: {} } } });
    const { storage, uploads } = makeStorage(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="0.6"><rect width="300" height="0.6" fill="red"/><rect x="300" width="700" height="0.6" fill="blue"/></svg>',
      ),
    );
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: svgDoc(),
      sizes: [{ height: 5 }],
      formats: ['png'],
    });
    assert.equal(failed, 0);
    assert.deepEqual(
      [created[0].actualWidth, created[0].actualHeight],
      [5000, 5],
    );
    // Cropped: x = 1200 shows SVG x ≈ 344 (blue). Squeezed it would show x = 240 (red).
    assert.ok(isBlue(await rgbAt(uploads[0].body, 1200, 2)));
  });

  test('a derived side follows the SVG, not the rounded raster', async () => {
    // 620w alone renders at density 223: the raster is 619×310 (619.4×309.7), from which a
    // width-only resize would derive 310.5 → 311.
    installApp();
    const { storage } = makeStorage(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="red"/></svg>',
      ),
    );
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: svgDoc(),
      sizes: [{ width: 620 }, { height: 25 }],
      formats: ['jpeg'],
    });
    assert.equal(failed, 0);
    const dims = Object.fromEntries(
      created.map((p) => [p.sizeKey, `${p.actualWidth}x${p.actualHeight}`]),
    );
    assert.deepEqual(dims, { '620w': '620x310', '25h': '50x25' });
  });

  test('a normal SVG keeps its output sizes for cover, fit, width-only and height-only sizes', async () => {
    // A derived side (width-only, height-only) is the nearest whole pixel to the SVG's real
    // aspect ratio, whatever density the shared raster was rendered at. The per-variant
    // re-render this replaces usually agreed; where it was off by one, the comment says so.
    const cases: Array<[string, Record<string, string>]> = [
      [
        'width="200" height="100"',
        {
          fit: '200x100',
          // 620 × 100 / 200 = 310 exactly (the raster is 619×310 at this density).
          '620w': '620x310',
          '100w': '100x50',
          '400h': '800x400',
          '25h': '50x25',
          '300x300': '300x300',
        },
      ],
      [
        'width="300" height="200"',
        {
          fit: '300x200',
          '620w': '620x413',
          '100w': '100x67',
          '400h': '600x400',
          '25h': '38x25',
          '300x300': '300x300',
        },
      ],
      [
        'width="8" height="8"',
        {
          fit: '8x8',
          '620w': '620x620',
          '100w': '100x100',
          '400h': '400x400',
          '25h': '25x25',
          '300x300': '300x300',
        },
      ],
      [
        'width="1000" height="10"',
        {
          fit: '1000x10',
          '620w': '620x6',
          '100w': '100x1',
          '400h': '5000x400',
          '25h': '2500x25', // 25 × 1000 / 10; the re-render gave 2497

          '300x300': '300x300',
        },
      ],
      [
        'width="37" height="91"',
        {
          fit: '37x91',
          '620w': '620x1525', // 620 × 91 / 37 = 1524.86; the re-render gave 1524

          '100w': '100x246',
          '400h': '163x400',
          '25h': '10x25',
          '300x300': '300x300',
        },
      ],
      [
        'width="333.3" height="77.7"',
        {
          fit: '333x78',
          '620w': '620x145', // 620 × 77.7 / 333.3 = 144.54
          '100w': '100x23',
          '400h': '1716x400', // 400 × 333.3 / 77.7 = 1715.83; the re-render gave 1717
          '25h': '107x25',
          '300x300': '300x300',
        },
      ],
      [
        'viewBox="0 0 100 50"',
        {
          fit: '100x50',
          '620w': '620x310',
          '100w': '100x50',
          '400h': '800x400',
          '25h': '50x25',
          '300x300': '300x300',
        },
      ],
      [
        'width="3000" height="2000"',
        {
          fit: '1800x1200',
          '620w': '620x413',
          '100w': '100x67',
          '400h': '600x400',
          '25h': '38x25',
          '300x300': '300x300',
        },
      ],
    ];
    for (const [attributes, expected] of cases) {
      resetResizerForTests();
      resetAppInstance();
      installApp();
      const { storage, uploads } = makeStorage(
        Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}><rect width="100%" height="100%" fill="red"/></svg>`,
        ),
      );
      const { mediaStore } = makeMediaStore(null);
      const r = new FrameworkResizer({ storage, media: mediaStore });
      const { created, failed } = await r.generate({
        media: svgDoc(),
        sizes: [
          { fit: true },
          { width: 620 },
          { width: 100 },
          { height: 400 },
          { height: 25 },
          { width: 300, height: 300 },
        ],
        formats: ['jpeg'],
      });
      assert.equal(failed, 0, attributes);
      const dims = Object.fromEntries(
        created.map((p) => [p.sizeKey, `${p.actualWidth}x${p.actualHeight}`]),
      );
      assert.deepEqual(dims, expected, attributes);
      for (const upload of uploads) {
        assert.equal((await sharp(upload.body).metadata()).format, 'jpeg');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// One preview row per identity: the media store reports what it stored
// ---------------------------------------------------------------------------

describe('one preview row per identity', () => {
  /**
   * A media store that stores only the previews `keep` accepts, as if another worker won the
   * rest. `load` answers every loadMedia (the worker's first read, then its reloads).
   */
  function partialMedia(
    load: () => MediaLike | null,
    keep: (p: Preview) => boolean,
  ) {
    const appended: Preview[][] = [];
    const mediaStore = fakeMedia({
      load: async () => load(),
      appendPreviews: async (_mediaId, previews) => {
        appended.push(previews);
        return previews.filter(keep);
      },
    });
    return { mediaStore, appended };
  }

  // The webp row another worker stored first.
  const otherWorkersWebp: Preview = {
    storageRef: { bucket: 'previews', key: 'other-worker.webp' },
    identity: 'default:default:20x20:webp:none',
    sizeKey: '20x20',
    format: 'webp',
    contentType: 'image/webp',
  };

  /** The media with stored dimensions and `previews`, stamped fresh (the other worker's rows). */
  function storedDoc(previews: Preview[]): MediaLike {
    return stampFresh(
      mediaDoc({
        original: { width: 64, height: 48 },
        previews: previews.map((row) => ({ ...row })),
      }),
    );
  }

  /** The media without previews on the first read, with the other worker's row afterwards. */
  function racedMedia() {
    let loads = 0;
    return () => {
      loads += 1;
      return storedDoc(loads === 1 ? [] : [otherWorkersWebp]);
    };
  }

  test('every generated preview carries its identity', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: { watermark: {} },
    });
    await processTask(
      task({
        pipeline: 'watermark',
        previews: [variant({ filters: { blur: 3 } }), fitVariant],
      }),
    );
    assert.deepEqual(appendCalls[0].previews.map((p) => p.identity).sort(), [
      'default:watermark:20x20:jpeg:blur:3',
      'default:watermark:fit:jpeg:none',
    ]);

    resetResizerForTests();
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      name: 'listings',
    });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['webp'],
    });
    assert.equal(created[0].identity, 'listings:default:20x20:webp:none');
  });

  test('eager: rows the media store left out are not created, not appended and logged once', async () => {
    const { logs } = installApp();
    const { storage, uploads } = makeStorage(redPng);
    // Eager generate never loads first: every read is the reload after the write.
    const { mediaStore } = partialMedia(
      () => storedDoc([otherWorkersWebp]),
      (p) => p.format === 'jpeg',
    );
    const fired: Preview[] = [];
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      hooks: {
        onPreviewGenerated: (preview: unknown) => {
          fired.push(preview as Preview);
        },
      },
    });
    const media = mediaDoc();
    const { created, failed } = await r.generate({
      media,
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg', 'webp'],
    });
    assert.equal(failed, 0);
    assert.deepEqual(
      created.map((p) => p.format),
      ['jpeg'],
    );
    assert.deepEqual(
      media.previews?.map((p) => p.format),
      ['jpeg'],
    );
    assert.deepEqual(
      fired.map((p) => p.format),
      ['jpeg'],
    );
    const webpKey = uploads.find((u) => u.contentType === 'image/webp')?.key;
    assert.ok(webpKey);
    const mentions = [...logs.warn, ...logs.error, ...logs.info].filter((l) =>
      String(l[0]).includes(webpKey),
    );
    assert.equal(mentions.length, 1, 'the unrecorded upload is logged once');
    assert.match(String(mentions[0][0]), /another worker/);
    assert.equal(logs.error.length, 0);
  });

  test('queued: an identity another worker stored first counts as covered', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore, appended } = partialMedia(
      racedMedia(),
      (p) => p.format === 'jpeg',
    );
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await processTask(
      task({ previews: [variant(), variant({ format: 'webp' })] }),
    );
    assert.equal(appended.length, 1);
    assert.equal(appended[0].length, 2);
  });

  test('queued: a row left out that the reload does not show is not stored: the task is incomplete', async () => {
    const { logs } = installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore } = partialMedia(
      () => mediaDoc(),
      (p) => p.format === 'jpeg',
    );
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
    });
    await assert.rejects(
      () =>
        processTask(
          task({ previews: [variant(), variant({ format: 'webp' })] }),
        ),
      (err: unknown) =>
        err instanceof ResizeGenerateError &&
        err.code === 'RESIZE_WORKER_INCOMPLETE' &&
        err.missing.includes('default:default:20x20:webp:none'),
    );
    const webpKey = uploads.find((u) => u.contentType === 'image/webp')?.key;
    assert.ok(webpKey);
    const entry = logs.error.find((l) => String(l[0]).includes(webpKey));
    assert.ok(entry, 'the unrecorded upload is named');
    assert.doesNotMatch(String(entry[0]), /another worker/);
  });

  test('rows left out because the media no longer exists are reported as such', async () => {
    const { logs } = installApp();
    const { storage, uploads } = makeStorage(redPng);
    // A driver resolves with an empty list when the media document is gone.
    const { mediaStore } = partialMedia(
      () => null,
      () => false,
    );
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg', 'webp'],
    });
    assert.equal(failed, 0);
    assert.deepEqual(created, []);
    const entries = logs.warn.filter((l) =>
      /no longer exists/.test(String(l[0])),
    );
    assert.equal(entries.length, 1);
    for (const upload of uploads) {
      assert.ok(String(entries[0][0]).includes(upload.key), upload.key);
    }
    assert.ok(
      ![...logs.warn, ...logs.error].some((l) =>
        /another worker/.test(String(l[0])),
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// A source no larger than a WxH box: a cleaned preview at its own size
// ---------------------------------------------------------------------------

describe('a source smaller than the box', () => {
  test('a 100×80 JPEG with EXIF and GPS at 300×300 gives 100×80 in every format, without EXIF', async () => {
    installApp();
    assert.ok((await sharp(exifJpeg).metadata()).exif, 'fixture has EXIF');
    const { storage, uploads } = makeStorage(exifJpeg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 300, height: 300 }],
      formats: ['jpeg', 'webp', 'avif'],
    });
    assert.equal(failed, 0);
    assert.equal(created.length, 3);
    for (const preview of created) {
      assert.equal(preview.sizeKey, '300x300');
      assert.equal(preview.actualWidth, 100, preview.format);
      assert.equal(preview.actualHeight, 80, preview.format);
    }
    for (const upload of uploads) {
      const meta = await sharp(upload.body).metadata();
      assert.deepEqual([meta.width, meta.height], [100, 80], upload.key);
      assert.equal(meta.exif, undefined, `${upload.key} has no EXIF`);
    }
  });

  test('a pipeline with variantSteps keeps the full box its steps were written for', async () => {
    // A 200×50 watermark composited onto a 150×150 own-size image would fail every time.
    installApp();
    const mark = await sharp({
      create: { width: 200, height: 50, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
    const small = await sharp(texture(150, 150), {
      raw: { width: 150, height: 150, channels: 3 },
    })
      .jpeg()
      .withExif({ IFD0: { Artist: 'Someone' } })
      .toBuffer();
    const { storage, uploads } = makeStorage(small);
    const { mediaStore } = makeMediaStore(null);
    let steps = 0;
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: {
        default: {
          variantSteps: [
            async (r) => {
              steps += 1;
              return sharpToRaster(
                rasterToSharp(r).composite([
                  { input: mark, gravity: 'southeast' },
                ]),
              );
            },
          ],
        },
      },
    });
    const { created, failed } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 300, height: 300 }],
      formats: ['jpeg', 'webp'],
    });
    assert.equal(failed, 0);
    assert.equal(steps, 2);
    for (const preview of created) {
      assert.deepEqual([preview.actualWidth, preview.actualHeight], [300, 300]);
    }
    for (const upload of uploads) {
      const meta = await sharp(upload.body).metadata();
      assert.deepEqual([meta.width, meta.height], [300, 300]);
      assert.equal(meta.exif, undefined);
      const corner = await sharp(upload.body)
        .extract({ left: 290, top: 290, width: 1, height: 1 })
        .raw()
        .toBuffer();
      assert.ok(
        corner[0] > 200 && corner[1] > 200 && corner[2] > 200,
        'overlay',
      );
    }
  });

  test('fitting is decided against the requested box, then the cap still applies', async () => {
    // 120×60 fits the requested 200×200 box; the cap of 100 then scales it to 100×50 instead of
    // cropping it to the capped 100×100.
    installApp({ limits: { resultDimension: 100 } });
    const source = await sharp({
      create: { width: 120, height: 60, channels: 3, background: '#808080' },
    })
      .png()
      .toBuffer();
    const { storage } = makeStorage(source);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 200, height: 200 }],
      formats: ['jpeg'],
    });
    assert.deepEqual(
      [created[0].actualWidth, created[0].actualHeight],
      [100, 50],
    );
  });

  test('an image that is not scaled is not sharpened either', async () => {
    installApp({ encode: { formats: { png: {} } } });
    const { storage, uploads } = makeStorage(exifJpeg);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 300, height: 300 }],
      formats: ['png'],
    });
    // Lossless output of an unscaled, unsharpened image: the decoded source pixels.
    assert.equal(
      await psnr(uploads[0].body, exifJpeg),
      Number.POSITIVE_INFINITY,
    );
  });

  test('a source larger than the box in one direction is still cover-cropped', async () => {
    installApp();
    const wide = await sharp({
      create: { width: 1000, height: 200, channels: 3, background: '#808080' },
    })
      .png()
      .toBuffer();
    const { storage } = makeStorage(wide);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 300, height: 300 }],
      formats: ['jpeg'],
    });
    assert.deepEqual(
      [created[0].actualWidth, created[0].actualHeight],
      [300, 300],
    );
  });
});

// ---------------------------------------------------------------------------
// runResizeWorker
// ---------------------------------------------------------------------------

async function addTask(
  tasks: MemoryTaskQueue | PlainTaskQueue,
  over: Partial<NewTask> = {},
) {
  const { taskId: _taskId, attempts: _attempts, ...payload } = task();
  await tasks.add({ ...payload, ...over });
}

describe('runResizeWorker', () => {
  test('worker.enabled=false → clean no-op (claim NOT called); log says how to enable', async () => {
    const { logs } = installApp();
    const { tasks, claimedQueues } = observedQueue();
    new FrameworkResizer({ storage: makeStorage(redPng).storage, tasks });
    await runResizeWorker();
    assert.deepEqual(claimedQueues, []);
    assert.ok(
      logs.warn.some((l) =>
        String(l[0]).includes(
          'set worker: { enabled: true } in src/config/resize.ts',
        ),
      ),
    );
  });

  test('no task queue → logs an error and returns without preparing framework drivers', async () => {
    const { logs, getModelCalls } = installApp({ worker: { enabled: true } });
    new FrameworkResizer({ storage: makeStorage(redPng).storage });
    await runResizeWorker();
    assert.ok(logs.error.length >= 1);
    assert.equal(getModelCalls(), 0);
  });

  test('a worker with no Resizers fails before leasing', async () => {
    installApp({ worker: { enabled: true } });
    await assert.rejects(
      () => runResizeWorker(),
      (err: unknown) =>
        err instanceof ResizeSetupError && err.code === 'RESIZE_NO_RESIZER',
    );
  });

  test('default media store + unregistered mediaModelName → throws before claiming', async () => {
    setAppInstance({
      getConfig: () =>
        makeResizeConfig({
          mediaModelName: 'Media',
          worker: { enabled: true },
        }),
      getModel: () => false,
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    const { tasks, claimedQueues } = observedQueue();
    new FrameworkResizer({ storage: makeStorage(redPng).storage, tasks });
    await assert.rejects(
      () => runResizeWorker(),
      (err: unknown) =>
        err instanceof ResizeConfigError &&
        err.code === 'RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN',
    );
    assert.deepEqual(claimedQueues, []);
  });

  test('custom media store verify() runs before claim, and its failure stops the worker', async () => {
    installApp({ worker: { enabled: true } });
    const events: string[] = [];
    const { tasks } = observedQueue(() => {
      events.push('claim');
      process.emit('SIGTERM');
    });
    new FrameworkResizer({
      storage: makeStorage(redPng).storage,
      tasks,
      media: fakeMedia({
        // async: a rejected promise stops the worker only if verify() is awaited
        async verify() {
          events.push('verify');
          throw new ResizeConfigError('custom media store is misconfigured', {
            code: 'CUSTOM_STORE_INVALID',
          });
        },
      }),
      locks: memoryLocks(),
    });
    await assert.rejects(
      () => runResizeWorker(),
      (err: unknown) =>
        err instanceof ResizeConfigError && err.code === 'CUSTOM_STORE_INVALID',
    );
    assert.deepEqual(events, ['verify']);
    resetResizerForTests();
    events.length = 0;
    new FrameworkResizer({
      storage: makeStorage(redPng).storage,
      tasks,
      media: fakeMedia({
        async verify() {
          events.push('verify');
        },
      }),
      locks: memoryLocks(),
    });
    await runResizeWorker();
    assert.deepEqual(events, ['verify', 'claim']);
  });

  test('enabled + task queue → a claimed task reaches processTask', async () => {
    installApp({ worker: { enabled: true } });
    const { tasks } = observedQueue();
    let loads = 0;
    new FrameworkResizer({
      storage: makeStorage(redPng).storage,
      tasks,
      media: fakeMedia({
        load: async () => {
          loads++;
          return null;
        },
      }),
      locks: memoryLocks(),
    });
    await addTask(tasks, { previews: [variant()] });
    await runResizeWorker();
    assert.equal(loads, 1);
    assert.equal(tasks.rows[0].status, 'completed');
  });
});

describe('one worker serves every Resizer', () => {
  function register(
    tasks: MemoryTaskQueue | PlainTaskQueue,
    name = 'default',
    media = fakeMedia(),
  ) {
    return new FrameworkResizer({
      name,
      storage: makeStorage(redPng).storage,
      tasks,
      media,
      locks: memoryLocks(),
    });
  }

  test('one task queue serves both Resizers, and each task runs with its own Resizer', async () => {
    installApp({ worker: { enabled: true } });
    const { tasks, claimedQueues } = observedQueue();
    const loadedBy: string[] = [];
    const labelled = (label: string) =>
      fakeMedia({
        load: async () => {
          loadedBy.push(label);
          return null;
        },
      });
    register(tasks, 'default', labelled('default'));
    register(tasks, 'listings', labelled('listings'));
    await addTask(tasks, { resizer: 'listings' });
    await addTask(tasks);
    await runResizeWorker();
    assert.deepEqual(loadedBy, ['listings', 'default']);
    assert.deepEqual(claimedQueues, ['default', 'default', 'default']);
    assert.ok(tasks.rows.every((row) => row.status === 'completed'));
  });

  test('runResizeWorker({ queue }) consumes that queue only', async () => {
    installApp({ worker: { enabled: true } });
    const { tasks, claimedQueues } = observedQueue();
    register(tasks);
    await addTask(tasks);
    await addTask(tasks, { queue: 'bulk', mediaId: 'm2' });
    await runResizeWorker({ queue: 'bulk' });
    assert.deepEqual(claimedQueues, ['bulk', 'bulk']);
    assert.deepEqual(
      tasks.rows.map((row) => row.status),
      ['pending', 'completed'],
    );
  });

  test('Resizers with different task queues each get a worker loop on the queue', {
    timeout: 5000,
  }, async () => {
    installApp();
    const controller = new AbortController();
    let idle = 0;
    const stop = () => {
      if (++idle === 2) {
        controller.abort();
      }
    };
    const a = observedQueue(stop);
    const b = observedQueue(stop);
    register(a.tasks);
    register(b.tasks, 'listings');
    await runWorker({ queue: 'bulk', signal: controller.signal });
    assert.deepEqual(a.claimedQueues, ['bulk']);
    assert.deepEqual(b.claimedQueues, ['bulk']);
  });

  test('a failing claim retries while the sibling queue continues processing', async () => {
    const { logs } = installApp();
    const controller = new AbortController();
    const failing = new MemoryTaskQueue({ timing: { idlePollMs: 1 } });
    let attempts = 0;
    failing.claim = async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error('queue unreachable');
      }
      controller.abort();
      return null;
    };
    const sibling = new MemoryTaskQueue();
    register(failing);
    register(sibling, 'listings');
    await addTask(sibling, { resizer: 'listings' });
    await runWorker({
      signal: controller.signal,
      logger: {
        info() {},
        warn() {},
        error: (...args) => {
          logs.error.push(args);
        },
      },
    });
    assert.equal(attempts, 2);
    assert.equal(sibling.rows[0].status, 'completed');
    assert.ok(
      logs.error.some((args) => String(args[1]).includes('queue unreachable')),
    );
  });

  test('a throwing logger does not stop the loop', {
    timeout: 5000,
  }, async () => {
    installApp();
    // Each message the worker's logger refuses falls back to the console, muted here.
    const consoleError = mock.method(console, 'error', () => {});
    const consoleInfo = mock.method(console, 'info', () => {});
    const failing = new MemoryTaskQueue({ timing: { idlePollMs: 1 } });
    const claim = failing.claim.bind(failing);
    let claims = 0;
    failing.claim = async (...args: Parameters<MemoryTaskQueue['claim']>) => {
      claims += 1;
      if (claims === 1) {
        throw new Error('queue unreachable');
      }
      return claim(...args);
    };
    const sibling = new MemoryTaskQueue({ timing: { idlePollMs: 1 } });
    register(failing);
    register(sibling, 'listings');
    await addTask(failing);
    await addTask(sibling, { resizer: 'listings' });
    const rows = [...failing.rows, ...sibling.rows];
    const sinkDown = () => {
      throw new Error('log sink down');
    };
    const controller = new AbortController();
    const outcome = runWorker({
      signal: controller.signal,
      logger: { info: sinkDown, warn: sinkDown, error: sinkDown },
    }).then(
      () => 'resolved',
      (err: unknown) => err,
    );
    const until = Date.now() + 4000;
    try {
      while (!rows.every((row) => row.status === 'completed')) {
        assert.ok(Date.now() < until, 'both tasks were completed');
        await new Promise((r) => setTimeout(r, 5));
      }
    } finally {
      controller.abort();
    }
    assert.equal(await outcome, 'resolved');
    const said = (calls: typeof consoleError.mock.calls) =>
      calls.map((call) => String(call.arguments[0]));
    assert.ok(
      said(consoleError.mock.calls).some((m) =>
        m.includes('claiming a task failed'),
      ),
    );
    assert.ok(said(consoleInfo.mock.calls).includes('resize worker stopped'));
  });

  test('a sibling claim aborted during shutdown does not reject the worker', async () => {
    installApp();
    const controller = new AbortController();
    const waiting = new MemoryTaskQueue();
    let aborted = false;
    waiting.claim = (_queue, _leaseMs, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('aborted by sibling'));
          },
          { once: true },
        );
      });
    const stopping = observedQueue(() => controller.abort());
    register(waiting);
    register(stopping.tasks, 'listings');
    await runWorker({ signal: controller.signal });
    assert.equal(aborted, true);
  });

  test('a task queue that does not serve the queue is skipped; the others run', async () => {
    installApp();
    const controller = new AbortController();
    const served = observedQueue(() => controller.abort());
    const unserved = observedQueue(() => assert.fail('unserved queue claimed'));
    unserved.tasks.servesQueue = (queue) => queue === 'default';
    register(served.tasks);
    register(unserved.tasks, 'listings');
    await runWorker({ queue: 'bulk', signal: controller.signal });
    assert.deepEqual(served.claimedQueues, ['bulk']);
    assert.deepEqual(unserved.claimedQueues, []);
  });

  test('drivers given as functions are loaded before the worker groups its loops', {
    timeout: 5000,
  }, async () => {
    installApp();
    const controller = new AbortController();
    const { tasks, claimedQueues } = observedQueue(() => controller.abort());
    let loads = 0;
    new Resizer({
      storage: makeStorage(redPng).storage,
      media: async () =>
        fakeMedia({
          load: async () => {
            loads++;
            return null;
          },
        }),
      locks: async () => memoryLocks(),
      tasks: async () => tasks,
    });
    await addTask(tasks);
    await runWorker({ signal: controller.signal });
    assert.deepEqual(claimedQueues, ['default', 'default']);
    assert.equal(loads, 1); // the task reached the lazily loaded media store
    assert.equal(tasks.rows[0].status, 'completed');
  });

  test('a queue no task queue serves is a setup error', async () => {
    installApp();
    const tasks = new MemoryTaskQueue();
    tasks.servesQueue = () => false;
    register(tasks);
    await assert.rejects(
      () => runWorker({ queue: 'bulk', signal: new AbortController().signal }),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_QUEUE_NOT_SERVED',
    );
  });

  test("a task renders without calling its Resizer's lock store", async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { locks, acquired, released } = makeLocks();
    new FrameworkResizer({
      storage,
      tasks: new PlainTaskQueue(),
      media: fakeMedia({ load: async () => mediaDoc() }),
      locks,
    });
    await processTask(task({ previews: [variant()] }));
    assert.equal(uploads.length, 1);
    assert.deepEqual(acquired, []);
    assert.deepEqual(released, []);
  });

  test('the worker verifies each Resizer (a bad lazy config fails before leasing)', async () => {
    installApp();
    const controller = new AbortController();
    const { tasks, claimedQueues } = observedQueue(() => controller.abort());
    new Resizer({
      storage: makeStorage(redPng).storage,
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
      config: () => ({ formats: [] }) as never,
    });
    await assert.rejects(
      () => runWorker({ signal: controller.signal }),
      (err: unknown) => err instanceof ResizeConfigError,
    );
    assert.deepEqual(claimedQueues, []);
  });

  test("task events reach only the owning Resizer's observers", async () => {
    installApp();
    const controller = new AbortController();
    const tasks = new MemoryTaskQueue({
      timing: {
        idlePollMs: 1,
        maxAttempts: 2,
        retryBackoffMs: { base: 1, max: 1 },
      },
    });
    const seen: unknown[][] = [];
    const boom = new Error('boom');
    new FrameworkResizer({
      storage: makeStorage(redPng).storage,
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
      hooks: {
        afterTaskComplete: () => {
          seen.push(['default', 'completed']);
        },
      },
    });
    new FrameworkResizer({
      name: 'listings',
      storage: makeStorage(redPng).storage,
      tasks,
      media: fakeMedia({
        load: async (id) => {
          if (id === 'bad') {
            throw boom;
          }
          return null;
        },
      }),
      locks: memoryLocks(),
      hooks: {
        afterTaskComplete: () => {
          seen.push(['listings', 'completed']);
        },
        onTaskFailed: (_task, error) => {
          seen.push(['listings', 'failed', error]);
        },
        onTaskDeadLettered: (_task, error) => {
          seen.push(['listings', 'dead', error]);
          controller.abort();
        },
      },
    });
    await addTask(tasks, { resizer: 'listings' });
    await addTask(tasks, { resizer: 'listings', mediaId: 'bad' });
    await runWorker({ signal: controller.signal, logger: silent });
    assert.deepEqual(seen, [
      ['listings', 'completed'],
      ['listings', 'failed', boom],
      ['listings', 'dead', boom],
    ]);
    assert.deepEqual(
      tasks.rows.map((row) => row.status),
      ['completed', 'dead'],
    );
  });

  test('an event for an unknown Resizer is logged, not thrown', async () => {
    const { logs } = installApp({ worker: { enabled: true } });
    const { tasks } = observedQueue(undefined, PlainTaskQueue);
    register(tasks);
    await addTask(tasks, { resizer: 'ghost' });
    await runResizeWorker();
    assert.ok(logs.error.some((l) => String(l[0]).includes("'ghost'")));
    // logged by the worker's handler itself, not caught as a throwing event handler
    assert.ok(
      !logs.error.some((l) => String(l[0]).includes('event handler failed')),
    );
    assert.equal(tasks.rows[0].status, 'pending');
    assert.match(
      tasks.rows[0].error ?? '',
      /Resizer 'ghost' is not served by this worker/,
    );
  });

  test('a task for an unregistered Resizer fails with RESIZE_NO_RESIZER', async () => {
    installApp();
    register(new MemoryTaskQueue());
    await assert.rejects(
      () => processTask(task({ resizer: 'ghost' })),
      (err: unknown) =>
        err instanceof ResizeSetupError && err.code === 'RESIZE_NO_RESIZER',
    );
  });

  test('every Resizer verifies its media store before the worker starts', async () => {
    installApp();
    const controller = new AbortController();
    const { tasks, claimedQueues } = observedQueue(() => controller.abort());
    register(tasks);
    new FrameworkResizer({
      name: 'listings',
      storage: makeStorage(redPng).storage,
      media: fakeMedia({
        verify() {
          throw new ResizeConfigError('listings media store is misconfigured', {
            code: 'LISTINGS_STORE_INVALID',
          });
        },
      }),
    });
    await assert.rejects(
      () => runWorker({ signal: controller.signal }),
      (err: unknown) =>
        err instanceof ResizeConfigError &&
        err.code === 'LISTINGS_STORE_INVALID',
    );
    assert.deepEqual(claimedQueues, []);
  });

  test('the ResizeWorker command passes --queue through', async () => {
    installApp({ worker: { enabled: true } });
    const { tasks, claimedQueues } = observedQueue();
    register(tasks);
    assert.equal(ResizeWorker.commandArguments.queue.type, 'string');
    assert.equal(await new ResizeWorker({}, {}, { queue: 'bulk' }).run(), true);
    assert.deepEqual(claimedQueues, ['bulk']);
    await new ResizeWorker({}, {}, {}).run();
    assert.deepEqual(claimedQueues, ['bulk', 'default']);
  });
});

// ---------------------------------------------------------------------------
// Generation and worker coverage are scoped per Resizer and pipeline
// ---------------------------------------------------------------------------

describe('scoped generation', () => {
  const cleanPreview: Preview = {
    storageRef: { bucket: 'previews', key: 'clean.jpeg' },
    sizeKey: '20x20',
    format: 'jpeg',
    contentType: 'image/jpeg',
  };

  test('generate records the Resizer and pipeline on every created preview', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({ storage, media: mediaStore });
    const { created } = await r.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
    });
    assert.equal(created[0].resizer, 'default');
    assert.equal(created[0].pipeline, 'default');

    resetResizerForTests();
    const listings = new FrameworkResizer({
      name: 'listings',
      storage,
      media: mediaStore,
      pipelines: { watermark: {} },
    });
    const watermarked = await listings.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
      pipeline: 'watermark',
    });
    assert.equal(watermarked.created[0].resizer, 'listings');
    assert.equal(watermarked.created[0].pipeline, 'watermark');
  });

  test('a default preview does not stop generation for another pipeline', async () => {
    installApp();
    const { storage, uploads } = makeStorage(redPng);
    const { mediaStore } = makeMediaStore(null);
    const r = new FrameworkResizer({
      storage,
      media: mediaStore,
      pipelines: { watermark: {} },
    });
    const media = stampFresh(
      mediaDoc({
        original: { width: 64, height: 48 },
        previews: [{ ...cleanPreview }],
      }),
      { config: r.config },
    );
    const same = await r.generate({
      media,
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
    });
    assert.equal(same.created.length, 0);
    const other = await r.generate({
      media,
      sizes: [{ width: 20, height: 20 }],
      formats: ['jpeg'],
      pipeline: 'watermark',
    });
    assert.equal(other.created.length, 1);
    assert.equal(uploads.length, 1);
  });

  test('a default preview does not count as coverage for a watermark task', async () => {
    installApp();
    const { storage } = makeStorage(redPng);
    // The reloaded media has only the default rendering of the requested variant.
    const media = mediaDoc({ previews: [cleanPreview] });
    const { mediaStore } = makeMediaStore(media);
    // The watermark variant fails here, so only the default row could cover it.
    new FrameworkResizer({
      storage,
      media: mediaStore,
      locks: makeLocks().locks,
      pipelines: {
        watermark: {
          variantSteps: [
            async () => {
              throw new Error('watermark failed');
            },
          ],
        },
      },
    });
    await assert.rejects(
      () => processTask(task({ pipeline: 'watermark', previews: [variant()] })),
      (err: unknown) =>
        err instanceof ResizeGenerateError &&
        err.code === 'RESIZE_WORKER_INCOMPLETE',
    );
  });
});

describe('runWorker (core)', () => {
  test('runs with an explicit signal and logger, without the framework worker switch', async () => {
    installApp(); // worker.enabled is false: only the framework entry checks it
    const controller = new AbortController();
    const { tasks, claimedQueues } = observedQueue(() => controller.abort());
    new FrameworkResizer({
      storage: makeStorage(redPng).storage,
      tasks,
      media: fakeMedia(),
      locks: memoryLocks(),
    });
    const logged: unknown[][] = [];
    await runWorker({
      signal: controller.signal,
      queue: 'bulk',
      logger: {
        info: (...a: unknown[]) => {
          logged.push(a);
        },
        warn() {},
        error() {},
      },
    });
    assert.deepEqual(claimedQueues, ['bulk']);
    assert.ok(logged.some((l) => String(l[0]).includes('stopped')));
  });
});

describe('preview rows record bytes, createdAt, origin and encodeSig', () => {
  /** A Processor on the default formats whose storage records every upload. */
  function rowDeps(
    fixture: Buffer,
    over: { pipelines?: PipelineRegistry; media?: MediaStore } = {},
  ) {
    const { storage, uploads } = makeStorage(fixture);
    const config = makeImageConfig();
    const appendCalls: Array<{
      previews: Preview[];
      backfillDims?: { width: number; height: number };
    }> = [];
    const pipelines = over.pipelines ?? new PipelineRegistry();
    const deps: ProcessorDeps = {
      // The pipeline versions reach the Catalog, as a Resizer wires them.
      catalog: new Catalog({
        config,
        versionOf: (p) =>
          pipelines.has(p) ? pipelines.get(p).version : undefined,
      }),
      media:
        over.media ??
        fakeMedia({
          appendPreviews: async (_mediaId, previews, backfillDims) => {
            appendCalls.push({ previews, backfillDims });
            return previews;
          },
        }),
      storage,
      decoders: createDecoderSet(),
      engine: new SharpEngine(),
      pipelines,
      hooks: new HookBus({ logger: silent }),
      config,
      logger: silent,
      name: 'default',
    };
    return { deps, config, uploads, appendCalls };
  }

  test('generate writes bytes, createdAt, origin and encodeSig on every row', async () => {
    const { deps, config, uploads, appendCalls } = rowDeps(redPng);
    const media = mediaDoc({
      original: { storageRef: { key: 'uploads/orig' }, width: 64, height: 48 },
    });
    const before = Date.now();
    const { created } = await new Processor(deps).generate({
      media,
      sizes: [{ width: 20, height: 20 }, { fit: true }],
      formats: ['jpeg', 'webp'],
    });
    const after = Date.now();
    assert.equal(created.length, 4);
    assert.deepEqual(appendCalls[0].previews, created);
    for (const row of created) {
      const upload = uploads.find(
        (u) => u.key === (row.storageRef as { key: string }).key,
      );
      assert.ok(upload, `the row points at its upload: ${row.identity}`);
      assert.equal(row.bytes, upload.body.length);
      assert.ok(row.createdAt instanceof Date);
      assert.ok(
        row.createdAt.getTime() >= before && row.createdAt.getTime() <= after,
      );
      assert.equal(
        row.origin,
        previewOrigin({ key: 'uploads/orig' }, { width: 64, height: 48 }),
      );
      assert.equal(
        row.encodeSig,
        encodeSignature(config, {
          format: row.format,
          fit: row.fit === true,
          version: undefined,
        }),
      );
    }
    // A fit row and a cover row of one format sign differently (maxSize counts for fit only).
    const sigs = new Set(created.map((row) => row.encodeSig));
    assert.equal(sigs.size, 4);
  });

  test('origin uses the measured dimensions when the original lacks them, with persist on or off', async () => {
    // orientedJpeg is stored 64×48 with EXIF orientation 6: displayed 48×64.
    const measured = previewOrigin(
      { key: 'uploads/orig' },
      { width: 48, height: 64 },
    );
    assert.notEqual(
      measured,
      previewOrigin({ key: 'uploads/orig' }, { width: 64, height: 48 }),
    );
    const sizes = [{ width: 10, height: 10 }];

    const unstored = rowDeps(orientedJpeg);
    const { created: raw } = await new Processor(unstored.deps).generate({
      media: mediaDoc(),
      sizes,
      formats: ['jpeg'],
      persist: false,
    });
    assert.equal(raw[0].origin, measured);
    assert.equal(unstored.appendCalls.length, 0);

    const stored = rowDeps(orientedJpeg);
    const { created } = await new Processor(stored.deps).generate({
      media: mediaDoc(),
      sizes,
      formats: ['jpeg'],
    });
    assert.equal(created[0].origin, measured);
    assert.deepEqual(stored.appendCalls[0].backfillDims, {
      width: 48,
      height: 64,
    });

    const appended: Preview[] = [];
    const queued = rowDeps(orientedJpeg, {
      media: fakeMedia({
        load: async () => mediaDoc(),
        appendPreviews: async (_mediaId, previews) => {
          appended.push(...previews);
          return previews;
        },
      }),
    });
    await new Processor(queued.deps).processTask(
      task({
        previews: [
          variant({
            sizeKey: '10x10',
            requestedWidth: 10,
            requestedHeight: 10,
          }),
        ],
      }),
    );
    assert.equal(appended.length, 1);
    assert.equal(appended[0].origin, measured);
    assert.equal(appended[0].encodeSig, raw[0].encodeSig);
  });

  test('origin signs the stored dimensions, not the measured pair, when the original has them', async () => {
    // orientedJpeg measures 48×64 (EXIF orientation 6); the media stores 64×48 for it.
    const ref = { key: 'uploads/orig' };
    const stored = previewOrigin(ref, { width: 64, height: 48 });
    const measured = previewOrigin(ref, { width: 48, height: 64 });
    assert.notEqual(stored, measured);
    const media = () =>
      mediaDoc({ original: { storageRef: ref, width: 64, height: 48 } });
    const sizes = [{ width: 10, height: 10 }];

    const eager = rowDeps(orientedJpeg);
    const { created } = await new Processor(eager.deps).generate({
      media: media(),
      sizes,
      formats: ['jpeg'],
    });
    assert.equal(created[0].origin, stored);
    assert.notEqual(created[0].origin, measured);
    assert.equal(eager.appendCalls.length, 1);
    assert.equal(eager.appendCalls[0].backfillDims, undefined);

    const appendCalls: Array<{
      previews: Preview[];
      backfillDims?: { width: number; height: number };
    }> = [];
    const queued = rowDeps(orientedJpeg, {
      media: fakeMedia({
        load: async () => media(),
        appendPreviews: async (_mediaId, previews, backfillDims) => {
          appendCalls.push({ previews, backfillDims });
          return previews;
        },
      }),
    });
    await new Processor(queued.deps).processTask(
      task({
        previews: [
          variant({
            sizeKey: '10x10',
            requestedWidth: 10,
            requestedHeight: 10,
          }),
        ],
      }),
    );
    assert.equal(appendCalls.length, 1);
    assert.equal(appendCalls[0].previews[0].origin, stored);
    assert.notEqual(appendCalls[0].previews[0].origin, measured);
    assert.equal(appendCalls[0].backfillDims, undefined);
  });

  test("a pipeline's version reaches encodeSig", async () => {
    const { deps, config } = rowDeps(redPng, {
      pipelines: new PipelineRegistry({ wm: { version: 'v2' } }),
    });
    const processor = new Processor(deps);
    const { created } = await processor.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['webp'],
      pipeline: 'wm',
    });
    assert.equal(
      created[0].encodeSig,
      encodeSignature(config, { format: 'webp', fit: false, version: 'v2' }),
    );
    const { created: plain } = await processor.generate({
      media: mediaDoc(),
      sizes: [{ width: 20, height: 20 }],
      formats: ['webp'],
    });
    assert.equal(
      plain[0].encodeSig,
      encodeSignature(config, { format: 'webp', fit: false }),
    );
    assert.notEqual(created[0].encodeSig, plain[0].encodeSig);
  });

  test('a task re-renders rows written before this version: the identity row is replaced, the identity-less row gets a new row beside it', async () => {
    // Rows from before previews recorded bytes, createdAt, origin and encodeSig: one with its
    // identity, one from before rows carried an identity. Neither can be proven fresh.
    const oldRows: Preview[] = [
      {
        storageRef: { key: 'previews/old-cover.jpeg' },
        identity: 'default:default:20x20:jpeg:none',
        resizer: 'default',
        pipeline: 'default',
        sizeKey: '20x20',
        requestedWidth: 20,
        requestedHeight: 20,
        actualWidth: 20,
        actualHeight: 20,
        format: 'jpeg',
        contentType: 'image/jpeg',
      },
      {
        storageRef: { key: 'previews/old-fit.jpeg' },
        sizeKey: 'fit',
        format: 'jpeg',
        contentType: 'image/jpeg',
        fit: true,
      },
    ];
    let downloads = 0;
    const appendCalls: Array<{
      mediaId: string;
      previews: Preview[];
      backfillDims?: { width: number; height: number };
    }> = [];
    const replaceCalls: Array<{
      mediaId: string;
      identities: string[];
      rows: Preview[];
    }> = [];
    const { deps, uploads } = rowDeps(redPng, {
      media: fakeMedia({
        // A new document per read, without stored dimensions: the reload has none either.
        load: async () => mediaDoc({ previews: oldRows }),
        appendPreviews: async (mediaId, previews, backfillDims) => {
          appendCalls.push({ mediaId, previews, backfillDims });
          return previews;
        },
        replacePreviews: async (mediaId, identities, rows) => {
          replaceCalls.push({ mediaId, identities, rows });
          return { stored: rows, removed: [oldRows[0]] };
        },
      }),
    });
    const download = deps.storage.download;
    deps.storage.download = async (ref) => {
      downloads += 1;
      return download(ref);
    };
    const { logger, logs } = recordingLogger();
    deps.logger = logger;
    await new Processor(deps).processTask(
      task({ previews: [variant(), fitVariant] }),
    );
    assert.equal(downloads, 1);
    assert.equal(uploads.length, 2);
    // Both identities are stored (the fit row's is derived from its fields), so both new rows
    // go to one replace; the measured dimensions go to one append of no rows.
    assert.equal(replaceCalls.length, 1);
    assert.deepEqual(
      replaceCalls[0].identities,
      replaceCalls[0].rows.map((row) => row.identity),
    );
    assert.deepEqual(
      replaceCalls[0].rows.map((row) => row.sizeKey),
      ['20x20', 'fit'],
    );
    assert.deepEqual(appendCalls, [
      { mediaId: 'm1', previews: [], backfillDims: { width: 64, height: 48 } },
    ]);
    // The reload still has no dimensions: the store dropped them, which is warned about once.
    assert.equal(
      logs.warn.filter((args) =>
        /did not record the original's dimensions of media m1/.test(
          String(args[0]),
        ),
      ).length,
      1,
    );
  });
});

// ---------------------------------------------------------------------------
// Each variant is timed from its encode to the end of its upload, and recorded with its outcome
// once the persist has said what became of it.
// ---------------------------------------------------------------------------

describe('variant metrics', () => {
  /** processorDeps() with a recording metrics sink and recording storage. */
  function measuredDeps() {
    const deps = processorDeps();
    const metrics = recordingMetrics();
    deps.metrics = metrics;
    const { storage, uploads } = makeStorage(redPng);
    deps.storage = storage;
    return { deps, metrics, uploads };
  }

  const timings = (metrics: ReturnType<typeof recordingMetrics>) =>
    metrics.calls.filter(
      (c) => c.kind === 'timing' && c.name === 'resize.variant',
    );
  const byteCounts = (metrics: ReturnType<typeof recordingMetrics>) =>
    metrics.calls.filter(
      (c) => c.kind === 'count' && c.name === 'resize.variant.bytes',
    );

  const twoSizes: SizeInput[] = [
    { width: 20, height: 20 },
    { width: 10, height: 10 },
  ];

  test('generate() records each stored variant in eager mode, with its bytes', async () => {
    const { deps, metrics } = measuredDeps();
    const { created } = await new Processor(deps).generate({
      media: mediaDoc(),
      sizes: twoSizes,
    });
    assert.equal(created.length, 2);
    const recorded = timings(metrics);
    assert.equal(recorded.length, 2);
    for (const call of recorded) {
      assert.deepEqual(call.labels, {
        pipeline: 'default',
        format: 'jpeg',
        mode: 'eager',
        outcome: 'stored',
      });
      assert.ok(call.value >= 0);
    }
    assert.deepEqual(
      recorded.map((c) => c.context),
      created.map((row) => ({ mediaId: 'm1', identity: row.identity })),
    );
    const bytes = byteCounts(metrics);
    assert.deepEqual(
      bytes.map((c) => ({ value: c.value, labels: c.labels })),
      created.map((row) => ({
        value: row.bytes,
        labels: { pipeline: 'default', format: 'jpeg' },
      })),
    );
  });

  test('persist: false records rendered variants', async () => {
    const { deps, metrics } = measuredDeps();
    const { created } = await new Processor(deps).generate({
      media: mediaDoc(),
      sizes: twoSizes,
      persist: false,
    });
    assert.equal(created.length, 2);
    assert.deepEqual(
      timings(metrics).map((c) => c.labels.outcome),
      ['rendered', 'rendered'],
    );
    assert.deepEqual(
      byteCounts(metrics).map((c) => c.value),
      created.map((row) => row.bytes),
    );
  });

  test('a failed variant records failed with its code and is still logged, as a warning', async () => {
    const { deps, metrics } = measuredDeps();
    const { logger, logs } = recordingLogger();
    deps.logger = logger;
    deps.pipelines = new PipelineRegistry({
      default: {
        variantSteps: [
          (img, { variant: v }) => {
            if (v.sizeKey === '10x10') {
              throw new ResizeMediaError('the step refuses', {
                code: 'RESIZE_PIPELINE_STEP_INVALID',
              });
            }
            return img;
          },
        ],
      },
    });
    const { created, failed } = await new Processor(deps).generate({
      media: mediaDoc(),
      sizes: twoSizes,
    });
    assert.equal(created.length, 1);
    assert.equal(failed, 1);
    const failedCalls = timings(metrics).filter(
      (c) => c.labels.outcome === 'failed',
    );
    assert.equal(failedCalls.length, 1);
    assert.deepEqual(failedCalls[0].labels, {
      pipeline: 'default',
      format: 'jpeg',
      mode: 'eager',
      outcome: 'failed',
      code: 'RESIZE_PIPELINE_STEP_INVALID',
    });
    const identity = String(failedCalls[0].context.identity);
    assert.match(identity, /:10x10:/);
    assert.deepEqual(failedCalls[0].context, { mediaId: 'm1', identity });
    assert.ok(
      logs.warn.some((a) =>
        String(a[0]).includes(`variant ${identity} failed for media m1`),
      ),
    );
    // A failed variant uploaded nothing: only the stored one counts bytes.
    assert.deepEqual(
      byteCounts(metrics).map((c) => c.value),
      [created[0].bytes],
    );
  });

  test('a variant another worker stored first records duplicate', async () => {
    const { deps, metrics } = measuredDeps();
    const scope = { resizer: 'default', pipeline: 'default' };
    const identity = deps.catalog.identity(scope, variant());
    const dims = { width: 64, height: 48 };
    // The other worker's row carries the signatures this worker would record, so it is fresh.
    const stored = stampFresh(
      mediaDoc({
        original: dims,
        previews: [
          {
            storageRef: { key: 'previews/other-worker.jpeg' },
            identity,
            resizer: 'default',
            pipeline: 'default',
            sizeKey: '20x20',
            requestedWidth: 20,
            requestedHeight: 20,
            format: 'jpeg',
            contentType: 'image/jpeg',
          },
        ],
      }),
      { config: deps.config },
    );
    let appended = false;
    deps.media = fakeMedia({
      load: async () => (appended ? stored : mediaDoc({ original: dims })),
      appendPreviews: async () => {
        appended = true;
        return [];
      },
    });
    await new Processor(deps).processTask(task({ previews: [variant()] }));
    const recorded = timings(metrics);
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0].labels, {
      pipeline: 'default',
      format: 'jpeg',
      mode: 'task',
      outcome: 'duplicate',
    });
    assert.deepEqual(recorded[0].context, {
      mediaId: 'm1',
      identity,
      taskId: 't1',
    });
    assert.equal(byteCounts(metrics).length, 1);
  });

  test('a concurrent row with other signatures does not cover the variant: the task fails incomplete', async () => {
    const { deps, metrics } = measuredDeps();
    const { logger, logs } = recordingLogger();
    deps.logger = logger;
    const scope = { resizer: 'default', pipeline: 'default' };
    const identity = deps.catalog.identity(scope, variant());
    const dims = { width: 64, height: 48 };
    // The other worker's row of the identity was made with other settings: stale here.
    const theirs = stampFresh(
      mediaDoc({
        original: dims,
        previews: [
          {
            storageRef: { key: 'previews/other-settings.jpeg' },
            identity,
            resizer: 'default',
            pipeline: 'default',
            sizeKey: '20x20',
            requestedWidth: 20,
            requestedHeight: 20,
            format: 'jpeg',
            contentType: 'image/jpeg',
          },
        ],
      }),
      {
        config: makeImageConfig({
          encode: { formats: { jpeg: { quality: 11 } } },
        }),
      },
    );
    let appended = false;
    deps.media = fakeMedia({
      load: async () => (appended ? theirs : mediaDoc({ original: dims })),
      // The store keeps its row of the identity and leaves this one out.
      appendPreviews: async () => {
        appended = true;
        return [];
      },
    });
    await assert.rejects(
      () => new Processor(deps).processTask(task({ previews: [variant()] })),
      (err: unknown) =>
        err instanceof ResizeGenerateError &&
        err.code === 'RESIZE_WORKER_INCOMPLETE' &&
        err.missing.includes(identity),
    );
    const recorded = timings(metrics);
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0].labels, {
      pipeline: 'default',
      format: 'jpeg',
      mode: 'task',
      outcome: 'failed',
      code: 'RESIZE_WORKER_INCOMPLETE',
    });
    assert.deepEqual(recorded[0].context, {
      mediaId: 'm1',
      identity,
      taskId: 't1',
    });
    // Uploaded, not recorded: no bytes counted, and the upload is named.
    assert.equal(byteCounts(metrics).length, 0);
    assert.equal(logs.warn.length, 1);
    assert.match(
      String(logs.warn[0][0]),
      /with other settings or from another original/,
    );
  });

  test("eager: a variant left out for another worker's row with other signatures counts as failed", async () => {
    const { deps, metrics } = measuredDeps();
    const scope = { resizer: 'default', pipeline: 'default' };
    const identity = deps.catalog.identity(scope, variant());
    const dims = { width: 64, height: 48 };
    const theirs = stampFresh(
      mediaDoc({
        original: dims,
        previews: [
          {
            storageRef: { key: 'previews/other-settings.jpeg' },
            identity,
            resizer: 'default',
            pipeline: 'default',
            sizeKey: '20x20',
            requestedWidth: 20,
            requestedHeight: 20,
            format: 'jpeg',
            contentType: 'image/jpeg',
          },
        ],
      }),
      {
        config: makeImageConfig({
          encode: { formats: { jpeg: { quality: 11 } } },
        }),
      },
    );
    deps.media = fakeMedia({
      load: async () => theirs,
      // The store keeps its row of 20x20 and stores 10x10.
      appendPreviews: async (_mediaId, previews) =>
        previews.filter((row) => row.sizeKey === '10x10'),
    });
    const { created, failed } = await new Processor(deps).generate({
      media: mediaDoc({ original: dims }),
      sizes: twoSizes,
    });
    assert.deepEqual(
      created.map((row) => row.sizeKey),
      ['10x10'],
    );
    assert.equal(failed, 1);
    assert.deepEqual(
      timings(metrics).map((c) => [c.labels.outcome, c.labels.code]),
      [
        ['failed', 'RESIZE_WORKER_INCOMPLETE'],
        ['stored', undefined],
      ],
    );
  });

  test('a persist that throws records failed for every rendered variant and rethrows', async () => {
    const { deps, metrics } = measuredDeps();
    const db = new Error('db');
    deps.media = fakeMedia({
      load: async () => mediaDoc(),
      appendPreviews: async () => {
        throw db;
      },
    });
    await assert.rejects(
      () =>
        new Processor(deps).generate({ media: mediaDoc(), sizes: twoSizes }),
      (err: unknown) => err === db,
    );
    const recorded = timings(metrics);
    assert.equal(recorded.length, 2);
    for (const call of recorded) {
      assert.deepEqual(call.labels, {
        pipeline: 'default',
        format: 'jpeg',
        mode: 'eager',
        outcome: 'failed',
      });
    }
    assert.equal(byteCounts(metrics).length, 0);
  });

  test('a persist that throws a module error records failed with its code', async () => {
    const { deps, metrics } = measuredDeps();
    deps.media = fakeMedia({
      load: async () => mediaDoc(),
      appendPreviews: async () => undefined as unknown as Preview[],
    });
    await assert.rejects(
      () =>
        new Processor(deps).generate({ media: mediaDoc(), sizes: twoSizes }),
      { code: 'RESIZE_MEDIA_APPEND_RESULT_INVALID' },
    );
    const recorded = timings(metrics);
    assert.equal(recorded.length, 2);
    for (const call of recorded) {
      assert.deepEqual(call.labels, {
        pipeline: 'default',
        format: 'jpeg',
        mode: 'eager',
        outcome: 'failed',
        code: 'RESIZE_MEDIA_APPEND_RESULT_INVALID',
      });
    }
    assert.equal(byteCounts(metrics).length, 0);
  });

  test('an append that throws after storing part of its rows records those as stored, the rest failed', async () => {
    const { deps, metrics } = measuredDeps();
    const doc = mediaDoc();
    const db = new Error('db');
    deps.media = fakeMedia({
      load: async () => doc,
      // A driver that writes one row at a time and fails on the second.
      appendPreviews: async (_mediaId, previews) => {
        doc.previews = [...(doc.previews ?? []), previews[0]];
        throw db;
      },
    });
    await assert.rejects(
      () =>
        new Processor(deps).generate({ media: mediaDoc(), sizes: twoSizes }),
      (err: unknown) => err === db,
    );
    assert.deepEqual(
      timings(metrics).map((c) => [c.labels.outcome, c.context?.identity]),
      [
        ['stored', doc.previews?.[0]?.identity],
        [
          'failed',
          deps.catalog.identity(
            { resizer: 'default', pipeline: 'default' },
            variant({
              sizeKey: '10x10',
              requestedWidth: 10,
              requestedHeight: 10,
            }),
          ),
        ],
      ],
    );
    assert.equal(byteCounts(metrics).length, 1);
  });

  test('a row the persist leaves out that no row holds records failed with no code', async () => {
    const { deps, metrics } = measuredDeps();
    // The store keeps nothing and the reload holds nothing: neither stored nor a duplicate.
    deps.media = fakeMedia({
      load: async () => mediaDoc(),
      appendPreviews: async () => [],
    });
    await assert.rejects(
      () => new Processor(deps).processTask(task({ previews: [variant()] })),
      { code: 'RESIZE_WORKER_INCOMPLETE' },
    );
    const recorded = timings(metrics);
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0].labels, {
      pipeline: 'default',
      format: 'jpeg',
      mode: 'task',
      outcome: 'failed',
    });
    assert.equal(byteCounts(metrics).length, 0);
  });

  test('a task variant with an unconfigured format records failed at 0 ms with its code, labelled unconfigured', async () => {
    const { deps, metrics } = measuredDeps();
    // A payload can name any format: one label value for all of them, the raw one in the context.
    const formats = ['gif', 'x-made-up', 'tiff2'];
    const unconfigured = formats.map((format) => variant({ format }));
    await assert.rejects(
      () => new Processor(deps).processTask(task({ previews: unconfigured })),
      { code: 'RESIZE_WORKER_INCOMPLETE' },
    );
    const recorded = timings(metrics);
    assert.equal(recorded.length, 3);
    for (const call of recorded) {
      assert.equal(call.value, 0);
      assert.deepEqual(call.labels, {
        pipeline: 'default',
        format: 'unconfigured',
        mode: 'task',
        outcome: 'failed',
        code: 'RESIZE_FORMAT_NOT_CONFIGURED',
      });
    }
    assert.deepEqual(
      recorded
        .map((c) => c.context)
        .sort((a, b) =>
          String(a?.rawFormat).localeCompare(String(b?.rawFormat)),
        ),
      unconfigured
        .map((v) => ({
          mediaId: 'm1',
          identity: deps.catalog.identity(
            { resizer: 'default', pipeline: 'default' },
            v,
          ),
          taskId: 't1',
          rawFormat: v.format,
        }))
        .sort((a, b) => a.rawFormat.localeCompare(b.rawFormat)),
    );
    assert.equal(byteCounts(metrics).length, 0);
  });

  test('processTask records task mode with the task id in the context', async () => {
    const { deps, metrics } = measuredDeps();
    await new Processor(deps).processTask(
      task({ taskId: 'task-7', previews: [variant()] }),
    );
    const recorded = timings(metrics);
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0].labels, {
      pipeline: 'default',
      format: 'jpeg',
      mode: 'task',
      outcome: 'stored',
    });
    assert.deepEqual(recorded[0].context, {
      mediaId: 'm1',
      identity: deps.catalog.identity(
        { resizer: 'default', pipeline: 'default' },
        variant(),
      ),
      taskId: 'task-7',
    });
  });
});

// ---------------------------------------------------------------------------
// The cleanup: after its persist, the worker (on its coverage read) and generate() (on one read
// of its own) delete the files the write left unreferenced, then fire onPreviewReplaced. After a
// refused replace, coverage and eager's failed count come from that read.
// ---------------------------------------------------------------------------

describe('cleanup after the persist', () => {
  const scope = { resizer: 'default', pipeline: 'default' };
  const dims = { width: 64, height: 48 };
  const oldRef = { bucket: 'previews', key: 'old' };
  // Every Processor below shares this config, so it builds identities and signatures.
  const base = processorDeps();
  const identityOf = (v: MissingPreview) => base.catalog.identity(scope, v);
  const ten = variant({
    sizeKey: '10x10',
    requestedWidth: 10,
    requestedHeight: 10,
  });
  const thirty = variant({
    sizeKey: '30x30',
    requestedWidth: 30,
    requestedHeight: 30,
  });

  /** A stored row of `v` with no signatures: stale, so a render replaces it. */
  function staleRow(
    v: MissingPreview = variant(),
    storageRef: Preview['storageRef'] = oldRef,
  ): Preview {
    return {
      identity: identityOf(v),
      storageRef,
      sizeKey: v.sizeKey,
      format: 'jpeg',
      contentType: 'image/jpeg',
    };
  }

  /** A row of `v` stored with this config's signatures (another worker's): fresh. */
  function freshRow(v: MissingPreview, key: string): Preview {
    const doc = stampFresh(
      mediaDoc({
        original: dims,
        previews: [staleRow(v, { bucket: 'previews', key })],
      }),
      { config: base.config },
    );
    return (doc.previews ?? [])[0];
  }

  /**
   * A Processor over one media document (docMedia) whose storage records every delete, with the
   * loads counted and the deletes and onPreviewReplaced taps in one `events` list.
   */
  function cleanupWorld(opts: { cleanup?: boolean; previews?: Preview[] }) {
    const deps = processorDeps();
    if (opts.cleanup !== undefined) {
      deps.cleanup = opts.cleanup;
    }
    const { logger, logs } = recordingLogger();
    deps.logger = logger;
    const doc = mediaDoc({ original: dims, previews: opts.previews });
    const store = docMedia(new Map([['m1', doc]]));
    let loads = 0;
    const load = store.loadMedia;
    store.loadMedia = async (id) => {
      loads += 1;
      return load(id);
    };
    deps.media = store;
    const events: string[] = [];
    const deleted: string[] = [];
    const { storage, uploads } = makeStorage(redPng);
    storage.delete = async (ref) => {
      deleted.push(refKey(ref));
      events.push(`delete:${refKey(ref)}`);
    };
    deps.storage = storage;
    deps.hooks.add('onPreviewReplaced', (row) => {
      events.push(`replaced:${refKey((row as Preview).storageRef)}`);
    });
    return {
      deps,
      doc,
      store,
      storage,
      uploads,
      deleted,
      events,
      logs,
      loads: () => loads,
    };
  }

  test('the worker deletes a replaced file after its coverage read, then fires onPreviewReplaced', async () => {
    const w = cleanupWorld({ previews: [staleRow()] });
    let loadsAtDelete = -1;
    const remove = w.storage.delete;
    w.storage.delete = async (ref) => {
      loadsAtDelete = w.loads();
      await remove?.(ref);
    };
    await new Processor(w.deps).processTask(task({ previews: [variant()] }));
    assert.deepEqual(w.events, ['delete:old', 'replaced:old']);
    // Task start, then the coverage read; the delete waits for the second.
    assert.equal(w.loads(), 2);
    assert.equal(loadsAtDelete, 2);
    assert.deepEqual(w.deleted, ['old']);
  });

  test('generate() reads the media once, and only when it has files to delete', async () => {
    const sizes = [{ width: 20, height: 20 }];
    const fresh = cleanupWorld({});
    const first = await new Processor(fresh.deps).generate({
      media: structuredClone(fresh.doc),
      sizes,
    });
    assert.equal(first.created.length, 1);
    assert.equal(fresh.loads(), 0);
    assert.deepEqual(fresh.deleted, []);

    const stale = cleanupWorld({ previews: [staleRow()] });
    const result = await new Processor(stale.deps).generate({
      media: structuredClone(stale.doc),
      sizes,
    });
    assert.equal(result.created.length, 1);
    assert.equal(stale.loads(), 1);
    assert.deepEqual(stale.deleted, ['old']);
    assert.deepEqual(stale.events, ['delete:old', 'replaced:old']);
    assert.deepEqual(result.replaced, [oldRef]);
    assert.equal('undeleted' in result, false);
  });

  test('a thrown append deletes nothing', async () => {
    const w = cleanupWorld({});
    w.store.appendPreviews = async () => {
      throw new Error('db');
    };
    await assert.rejects(
      () => new Processor(w.deps).processTask(task({ previews: [variant()] })),
      /db/,
    );
    assert.equal(w.uploads.length, 1);
    assert.deepEqual(w.deleted, []);
  });

  test('a failed fresh read deletes nothing and logs what it kept', async () => {
    const w = cleanupWorld({});
    w.store.appendPreviews = async () => [];
    let calls = 0;
    w.store.loadMedia = async () => {
      calls += 1;
      if (calls === 1) {
        return w.doc;
      }
      throw new Error('read');
    };
    await assert.rejects(
      () => new Processor(w.deps).processTask(task({ previews: [variant()] })),
      /read/,
    );
    assert.deepEqual(w.deleted, []);
    const [upload] = w.uploads;
    assert.ok(upload);
    const kept = w.logs.warn.filter((args) =>
      /could not reload media m1/.test(String(args[0])),
    );
    assert.equal(kept.length, 1);
    assert.ok(String(kept[0][0]).includes(upload.key));
  });

  test('a ref another row or the original names is never deleted', async () => {
    // (a) The store leaves the upload out, but its fresh read holds a row of another Resizer
    // under the same ref (its keys in another order).
    const a = cleanupWorld({});
    a.store.appendPreviews = async (_id, previews) => {
      a.doc.previews = [
        {
          identity: 'other:default:20x20:jpeg:none',
          resizer: 'other',
          storageRef: {
            key: refKey(previews[0].storageRef),
            bucket: 'previews',
          },
          sizeKey: '20x20',
          format: 'jpeg',
          contentType: 'image/jpeg',
        },
      ];
      return [];
    };
    // The cleanup runs first and keeps the file; then the store check compares the left-out row
    // with the other Resizer's row under its ref, and fails the task.
    await assert.rejects(
      () => new Processor(a.deps).processTask(task({ previews: [variant()] })),
      { code: 'RESIZE_MEDIA_ROW_NOT_KEPT' },
    );
    assert.equal(a.uploads.length, 1);
    assert.deepEqual(a.deleted, []);

    // (b) A stale row that names the original's file: replaced, but never deleted or reported.
    const b = cleanupWorld({
      previews: [staleRow(variant(), { key: 'uploads/orig' })],
    });
    const result = await new Processor(b.deps).generate({
      media: structuredClone(b.doc),
      sizes: [{ width: 20, height: 20 }],
    });
    assert.equal(result.created.length, 1);
    assert.deepEqual(b.deleted, []);
    assert.equal('replaced' in result, false);
  });

  test('a failed delete is returned in undeleted and logged; the new row stays', async () => {
    const w = cleanupWorld({ previews: [staleRow()] });
    w.storage.delete = async (ref) => {
      throw new Error(`denied ${refKey(ref)}`);
    };
    const result = await new Processor(w.deps).generate({
      media: structuredClone(w.doc),
      sizes: [{ width: 20, height: 20 }],
    });
    assert.deepEqual(result.undeleted, [oldRef]);
    assert.equal(result.created.length, 1);
    assert.deepEqual(
      (w.doc.previews ?? []).map((row) => row.storageRef),
      [result.created[0].storageRef],
    );
    const failed = w.logs.warn.filter((args) =>
      /could not delete/.test(String(args[0])),
    );
    assert.equal(failed.length, 1);
  });

  test('cleanup: false, or a 0.4 media store and a storage without delete, keep 0.4 behaviour', async () => {
    const sizes = [{ width: 20, height: 20 }];
    const off = cleanupWorld({ cleanup: false, previews: [staleRow()] });
    const offResult = await new Processor(off.deps).generate({
      media: structuredClone(off.doc),
      sizes,
    });
    assert.equal(off.loads(), 0);
    assert.deepEqual(off.deleted, []);
    assert.deepEqual(off.events, ['replaced:old']);
    assert.deepEqual(offResult.replaced, [oldRef]);

    // A store written to the 0.4 contract (three arguments) over a storage without delete().
    const deps = processorDeps();
    let loads = 0;
    const rows = new Map([['m1', [staleRow()]]]);
    deps.media = fakeMedia({
      load: async () => {
        loads += 1;
        return mediaDoc({ original: dims, previews: rows.get('m1') });
      },
      previews: rows,
    });
    assert.equal(deps.storage.delete, undefined);
    const result = await new Processor(deps).generate({
      media: mediaDoc({ original: dims, previews: [staleRow()] }),
      sizes,
    });
    assert.equal(result.created.length, 1);
    assert.deepEqual(result.replaced, [oldRef]);
    assert.equal('undeleted' in result, false);
    assert.equal(loads, 0);
  });

  test('coverage after a refused replace comes from the fresh read alone', async () => {
    const w = cleanupWorld({
      previews: [freshRow(ten, 'y-at-start'), staleRow()],
    });
    w.store.loadMedia = async () => structuredClone(w.doc);
    // Another worker replaced the rows meanwhile: its fresh row of 20x20 is all the media holds.
    w.store.replacePreviews = async () => {
      w.doc.previews = [freshRow(variant(), 'x-other-worker')];
      return { stored: [], removed: [] };
    };
    const err = await new Processor(w.deps)
      .processTask(task({ previews: [variant(), ten] }))
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    // 0.4 counted 10x10 from the rows at task start, and completed.
    assert.ok(err instanceof ResizeGenerateError);
    assert.equal(err.code, 'RESIZE_WORKER_INCOMPLETE');
    assert.deepEqual(err.missing, [identityOf(ten)]);
    assert.equal(w.uploads.length, 1);
    assert.deepEqual(w.deleted, [w.uploads[0].key]);
  });

  test('generate() counts each refused variant the fresh read does not show fresh in failed', async () => {
    const tenRef = { bucket: 'previews', key: 'old-ten' };
    const w = cleanupWorld({ previews: [staleRow(), staleRow(ten, tenRef)] });
    // Another worker stored a fresh 20x20 meanwhile; 10x10 is still the stale row, and 30x30 is
    // the row this call appended.
    w.store.replacePreviews = async () => {
      const appended = (w.doc.previews ?? []).filter(
        (row) => row.identity === identityOf(thirty),
      );
      w.doc.previews = [
        freshRow(variant(), 'x-other-worker'),
        staleRow(ten, tenRef),
        ...appended,
      ];
      return { stored: [], removed: [] };
    };
    const result = await new Processor(w.deps).generate({
      media: structuredClone(w.doc),
      sizes: [
        { width: 20, height: 20 },
        { width: 10, height: 10 },
        { width: 30, height: 30 },
      ],
    });
    assert.deepEqual(
      result.created.map((row) => row.sizeKey),
      ['30x30'],
    );
    assert.equal(result.failed, 1);
    const kept = refKey(result.created[0].storageRef);
    assert.equal(w.uploads.length, 3);
    assert.deepEqual(
      [...w.deleted].sort(),
      w.uploads
        .map((upload) => upload.key)
        .filter((key) => key !== kept)
        .sort(),
    );
  });

  test('a left-out append whose reload failed is refused: the worker counts only the fresh read and does not compare the row', async () => {
    const w = cleanupWorld({ previews: [freshRow(ten, 'y-at-start')] });
    w.store.appendPreviews = async () => [];
    let calls = 0;
    w.store.loadMedia = async () => {
      calls += 1;
      if (calls === 1) {
        return structuredClone(w.doc);
      }
      if (calls === 2) {
        throw new Error('reload');
      }
      // Another worker's 20x20 row, made with other settings, holds the upload's ref (a store
      // that names files by their bytes): stale, and no store that lost a field.
      const theirs = stampFresh(
        mediaDoc({
          original: dims,
          previews: [staleRow(variant(), { ...oldRef, key: w.uploads[0].key })],
        }),
        {
          config: makeImageConfig({
            formats: ['jpeg'],
            encode: { formats: { jpeg: { quality: 11 } } },
          }),
        },
      );
      return theirs;
    };
    const err = await new Processor(w.deps)
      .processTask(task({ previews: [variant(), ten] }))
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    assert.equal(calls, 3);
    // 10x10 was fresh at task start, but the fresh read does not hold it.
    assert.ok(err instanceof ResizeGenerateError);
    assert.equal(err.code, 'RESIZE_WORKER_INCOMPLETE');
    assert.deepEqual(
      [...err.missing].sort(),
      [identityOf(ten), identityOf(variant())].sort(),
    );
    // The other worker's row names the file, so it is kept.
    assert.deepEqual(w.deleted, []);
  });

  test('generate() counts a left-out append whose reload failed in failed, unless the fresh read shows it fresh', async () => {
    const sizes = [
      { width: 20, height: 20 },
      { width: 30, height: 30 },
    ];
    for (const shown of [false, true]) {
      const w = cleanupWorld({});
      // The store keeps 30x30 and leaves 20x20 out; the reload that would tell why fails.
      w.store.appendPreviews = async (_id, previews) =>
        previews.filter((row) => row.sizeKey === '30x30');
      let calls = 0;
      w.store.loadMedia = async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('reload');
        }
        return mediaDoc({
          original: dims,
          previews: shown ? [freshRow(variant(), 'x-other-worker')] : [],
        });
      };
      const result = await new Processor(w.deps).generate({
        media: structuredClone(w.doc),
        sizes,
      });
      assert.equal(calls, 2);
      assert.deepEqual(
        result.created.map((row) => row.sizeKey),
        ['30x30'],
      );
      assert.equal(result.failed, shown ? 0 : 1, `shown: ${shown}`);
      const leftOut = w.uploads.find(
        (upload) => upload.key !== refKey(result.created[0].storageRef),
      );
      assert.deepEqual(w.deleted, [leftOut?.key]);
    }
  });

  test('generate() whose fresh read fails deletes nothing and counts every refused variant in failed', async () => {
    const tenRef = { bucket: 'previews', key: 'old-ten' };
    const w = cleanupWorld({ previews: [staleRow(), staleRow(ten, tenRef)] });
    w.store.replacePreviews = async () => ({ stored: [], removed: [] });
    let calls = 0;
    w.store.loadMedia = async () => {
      calls += 1;
      // The recorder's reload shows the media, so the replace was refused; the fresh read fails.
      if (calls === 1) {
        return structuredClone(w.doc);
      }
      throw new Error('read');
    };
    const result = await new Processor(w.deps).generate({
      media: structuredClone(w.doc),
      sizes: [
        { width: 20, height: 20 },
        { width: 10, height: 10 },
        { width: 30, height: 30 },
      ],
    });
    assert.equal(calls, 2);
    assert.deepEqual(
      result.created.map((row) => row.sizeKey),
      ['30x30'],
    );
    assert.equal(result.failed, 2);
    assert.deepEqual(w.deleted, []);
    const kept = w.logs.warn.filter((args) =>
      /could not reload media m1 to check/.test(String(args[0])),
    );
    assert.equal(kept.length, 1);
    const refused = w.uploads.filter(
      (upload) => upload.key !== refKey(result.created[0].storageRef),
    );
    assert.equal(refused.length, 2);
    for (const upload of refused) {
      assert.ok(String(kept[0][0]).includes(upload.key));
    }
    // The read's own error is logged once, beside the files it kept.
    const readErrors = w.logs.warn.filter(
      (args) => args[1] instanceof Error && args[1].message === 'read',
    );
    assert.equal(readErrors.length, 1);
    assert.match(
      String(readErrors[0][0]),
      /^resize generate: could not reload media m1 after its write/,
    );
  });

  test('generate() whose fresh read finds the media gone deletes the refused upload and counts no failure', async () => {
    const w = cleanupWorld({ previews: [staleRow()] });
    w.store.replacePreviews = async () => ({ stored: [], removed: [] });
    let calls = 0;
    w.store.loadMedia = async () => {
      calls += 1;
      // The recorder's reload still shows the media; by the fresh read it is gone.
      return calls === 1 ? structuredClone(w.doc) : null;
    };
    const result = await new Processor(w.deps).generate({
      media: structuredClone(w.doc),
      sizes: [{ width: 20, height: 20 }],
    });
    assert.equal(calls, 2);
    assert.deepEqual(result, { created: [], failed: 0 });
    assert.equal(w.uploads.length, 1);
    assert.deepEqual(w.deleted, [w.uploads[0].key]);
  });

  test('generate() with cleanup: false still makes the fresh read for a refused variant, and deletes nothing', async () => {
    const w = cleanupWorld({ cleanup: false, previews: [staleRow()] });
    // Another worker replaced the stale row with a fresh one meanwhile.
    w.store.replacePreviews = async () => {
      w.doc.previews = [freshRow(variant(), 'x-other-worker')];
      return { stored: [], removed: [] };
    };
    const result = await new Processor(w.deps).generate({
      media: structuredClone(w.doc),
      sizes: [{ width: 20, height: 20 }],
    });
    // The recorder's reload, which tells a refusal from a gone media, then the one fresh read: it
    // shows the variant fresh, so it is not counted as failed.
    assert.equal(w.loads(), 2);
    assert.deepEqual(result, { created: [], failed: 0 });
    assert.equal(w.uploads.length, 1);
    assert.deepEqual(w.deleted, []);
    assert.ok(
      !w.logs.warn.some((args) => /could not reload/.test(String(args[0]))),
    );
  });

  /**
   * Another call replaced the original of `w` with one of `size` and stored its fresh 20x20 row:
   * the media store now holds only that.
   */
  function replacedByWinner(
    w: ReturnType<typeof cleanupWorld>,
    size: { width: number; height: number },
  ): void {
    const winner = stampFresh(
      mediaDoc({
        original: { storageRef: { key: 'uploads/new' }, ...size },
        previews: [staleRow(variant(), { bucket: 'previews', key: 'x' })],
      }),
      { config: base.config },
    );
    w.doc.original = winner.original;
    w.doc.previews = winner.previews;
  }

  test("generate() judges a refused or left-out variant with the fresh document's dimensions after the original was replaced", async () => {
    for (const size of [dims, { width: 80, height: 60 }]) {
      // The replace: the caller's copy, loaded before, holds a stale 20x20 row, and the store
      // refuses the replace.
      const w = cleanupWorld({ previews: [staleRow()] });
      const callerCopy = structuredClone(w.doc);
      w.store.replacePreviews = async () => {
        replacedByWinner(w, size);
        return { stored: [], removed: [] };
      };
      const result = await new Processor(w.deps).generate({
        media: callerCopy,
        sizes: [{ width: 20, height: 20 }],
      });
      // The fresh read shows the variant fresh, whatever the new original's size.
      assert.deepEqual(result, { created: [], failed: 0 }, `${size.width}`);
      assert.deepEqual(w.deleted, [w.uploads[0].key]);

      // The append: the caller's copy, loaded before, holds no row of 20x20, and the store leaves
      // the append out, since the winner's row holds the identity.
      const a = cleanupWorld({});
      const appendCopy = structuredClone(a.doc);
      replacedByWinner(a, size);
      const appended = await new Processor(a.deps).generate({
        media: appendCopy,
        sizes: [{ width: 20, height: 20 }],
      });
      assert.deepEqual(appended, { created: [], failed: 0 }, `${size.width}`);
      assert.deepEqual(a.deleted, [a.uploads[0].key]);
      assert.ok(
        a.logs.warn.some((args) =>
          /already stored by another worker/.test(String(args[0])),
        ),
      );
    }
  });

  test("the worker's coverage judges the fresh read with its original's dimensions after the original was replaced", async () => {
    for (const size of [dims, { width: 80, height: 60 }]) {
      // The original is replaced and the winner's row stored while this task renders, so its
      // replace is refused (or its append left out).
      const w = cleanupWorld({ previews: [staleRow()] });
      w.store.replacePreviews = async () => {
        replacedByWinner(w, size);
        return { stored: [], removed: [] };
      };
      await new Processor(w.deps).processTask(task({ previews: [variant()] }));
      assert.deepEqual(w.deleted, [w.uploads[0].key], `${size.width}`);

      const a = cleanupWorld({});
      a.store.appendPreviews = async () => {
        replacedByWinner(a, size);
        return [];
      };
      await new Processor(a.deps).processTask(task({ previews: [variant()] }));
      assert.deepEqual(a.deleted, [a.uploads[0].key], `${size.width}`);
    }
  });

  test('the worker deletes its own upload when the media is gone at the coverage read, and completes as a no-op', async () => {
    const w = cleanupWorld({});
    // The media is deleted during the render: the append stores nothing, and every later read
    // finds it gone.
    w.store.appendPreviews = async () => [];
    let calls = 0;
    w.store.loadMedia = async () => {
      calls += 1;
      return calls === 1 ? structuredClone(w.doc) : null;
    };
    const result = await new Processor(w.deps).processTask(
      task({ previews: [variant()] }),
    );
    // Task start, the recorder's reload, then the coverage read.
    assert.equal(calls, 3);
    assert.deepEqual(result, { requested: 1, rendered: 0 });
    assert.equal(w.uploads.length, 1);
    assert.deepEqual(w.deleted, [w.uploads[0].key]);
    assert.ok(
      w.logs.info.some((args) =>
        /was deleted while processing — no-op complete/.test(String(args[0])),
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// A task still running at the stop deadline is detached: it starts no new upload, media write or
// delete.
// ---------------------------------------------------------------------------

describe('a task detached at the stop deadline', () => {
  test('a variant whose upload would start after the deadline is not uploaded, and nothing is recorded', async () => {
    // Without stored dimensions the gated write of the measured ones fails the task; with them
    // nothing is left to write, and the coverage check fails it.
    for (const [media, why] of [
      [mediaDoc(), /detached at the stop deadline; 0 uploaded preview/],
      [
        mediaDoc({ original: { width: 64, height: 48 } }),
        /is incomplete; missing/,
      ],
    ] as const) {
      const detached = new AbortController();
      const deps = processorDeps();
      const { logger, logs } = recordingLogger();
      deps.logger = logger;
      const { storage, uploads } = makeStorage(redPng);
      const { mediaStore, appendCalls } = makeMediaStore(media);
      deps.storage = storage;
      deps.media = mediaStore;
      // The deadline passes while the variant's step runs.
      deps.pipelines = new PipelineRegistry({
        default: {
          variantSteps: [
            (r) => {
              detached.abort();
              return r;
            },
          ],
        },
      });
      await assert.rejects(
        new Processor(deps).processTask(task({ previews: [variant()] }), {
          detached: detached.signal,
        }),
        { code: 'RESIZE_WORKER_INCOMPLETE', message: why },
      );
      assert.equal(uploads.length, 0);
      assert.equal(appendCalls.length, 0);
      // The skipped variant has no line of its own.
      assert.deepEqual(logs.warn, [], String(why));
    }
  });

  test('an upload that ends after the deadline is not recorded, and its ref is logged', async () => {
    const detached = new AbortController();
    const deps = processorDeps();
    const { logger, logs } = recordingLogger();
    deps.logger = logger;
    // The deadline passes while the upload runs.
    const { storage, uploads } = makeStorage(redPng, () => detached.abort());
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc());
    deps.storage = storage;
    deps.media = mediaStore;
    await assert.rejects(
      new Processor(deps).processTask(task({ previews: [variant()] }), {
        detached: detached.signal,
      }),
      { code: 'RESIZE_WORKER_INCOMPLETE' },
    );
    assert.equal(uploads.length, 1);
    assert.equal(appendCalls.length, 0);
    assert.ok(
      logs.warn.some(
        ([line]) =>
          String(line).includes('detached at the stop deadline') &&
          String(line).includes(uploads[0].key),
      ),
    );
  });

  test('a task detached after its write deletes nothing: the replaced file is kept and logged', async () => {
    const scope = { resizer: 'default', pipeline: 'default' };
    const dims = { width: 64, height: 48 };
    /** processTask over a media whose 20x20 row is stale; `abort`: the replace ends past the deadline. */
    const run = async (abort: boolean) => {
      const deps = processorDeps();
      const { logger, logs } = recordingLogger();
      deps.logger = logger;
      const stale: Preview = {
        identity: deps.catalog.identity(scope, variant()),
        storageRef: { bucket: 'previews', key: 'stale.jpg' },
        sizeKey: '20x20',
        format: 'jpeg',
        contentType: 'image/jpeg',
        encodeSig: 'another',
      };
      const rows = new Map([['m1', [stale]]]);
      const store = fakeMedia({
        previews: rows,
        load: async () =>
          mediaDoc({ original: dims, previews: rows.get('m1') }),
      });
      const detached = new AbortController();
      const replace = store.replacePreviews;
      // The write is acknowledged, then the deadline passes before the worker goes on.
      store.replacePreviews = async (...args) => {
        const out = await replace(...args);
        if (abort) {
          detached.abort();
        }
        return out;
      };
      deps.media = store;
      const deleted: string[] = [];
      const { storage } = makeStorage(redPng);
      storage.delete = async (ref) => {
        deleted.push(refKey(ref));
      };
      deps.storage = storage;
      await new Processor(deps).processTask(task({ previews: [variant()] }), {
        detached: detached.signal,
      });
      return { deleted, logs };
    };

    const kept = await run(true);
    assert.deepEqual(kept.deleted, []);
    assert.ok(
      kept.logs.warn.some(
        ([line]) =>
          String(line).includes('are not deleted') &&
          String(line).includes('stale.jpg'),
      ),
    );
    // Control: without the abort, phase A's rule deletes the replaced file.
    const control = await run(false);
    assert.deepEqual(control.deleted, ['stale.jpg']);
  });

  test('a task with only the measured dimensions to record, detached before that write, makes none', async () => {
    const detached = new AbortController();
    const deps = processorDeps();
    const scope = { resizer: 'default', pipeline: 'default' };
    // A 20x20 row signed for redPng's 64x48, on an original that never recorded its dimensions:
    // fresh once the source is measured, so only the dimensions are left to write.
    const { previews } = stampFresh(
      mediaDoc({
        original: { width: 64, height: 48 },
        previews: [
          {
            identity: deps.catalog.identity(scope, variant()),
            storageRef: { bucket: 'previews', key: 'fresh.jpg' },
            sizeKey: '20x20',
            format: 'jpeg',
            contentType: 'image/jpeg',
          },
        ],
      }),
      { config: deps.config },
    );
    const { storage, uploads } = makeStorage(redPng);
    const download = storage.download;
    // The deadline passes while the original downloads.
    storage.download = async (...args) => {
      detached.abort();
      return download(...args);
    };
    const { mediaStore, appendCalls } = makeMediaStore(mediaDoc({ previews }));
    deps.storage = storage;
    deps.media = mediaStore;
    await assert.rejects(
      new Processor(deps).processTask(task({ previews: [variant()] }), {
        detached: detached.signal,
      }),
      { code: 'RESIZE_WORKER_INCOMPLETE' },
    );
    assert.equal(uploads.length, 0);
    assert.equal(appendCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Freshness in the worker and in eager generate(): the warnings, the caller's dimensions, a
// persist that fails between its two writes, and a store that cannot replace.
// ---------------------------------------------------------------------------

describe('regenerating stale previews', () => {
  const dims = { width: 64, height: 48 };

  /** A 20x20 jpeg row of `pipeline`, as the worker stores it (not yet signed). */
  function storedRow(pipeline = 'default', key = 'previews/stored.jpeg') {
    return {
      storageRef: { key },
      identity: `default:${pipeline}:20x20:jpeg:none`,
      resizer: 'default',
      pipeline,
      sizeKey: '20x20',
      requestedWidth: 20,
      requestedHeight: 20,
      format: 'jpeg',
      contentType: 'image/jpeg',
    };
  }

  /** processorDeps() whose media holds a fresh 20x20 row of default and of wm, with a logger. */
  function allFreshDeps() {
    const deps = processorDeps();
    deps.pipelines = new PipelineRegistry({ wm: {} });
    const { logger, logs } = recordingLogger();
    deps.logger = logger;
    deps.media = fakeMedia({
      load: async () =>
        stampFresh(
          mediaDoc({
            original: dims,
            previews: [storedRow('default'), storedRow('wm')],
          }),
          { config: deps.config },
        ),
    });
    const allFresh = () =>
      logs.warn.filter((args) => /already fresh/.test(String(args[0])));
    return { deps, allFresh };
  }

  test('the all-fresh warning is logged once per pipeline', async () => {
    const { deps, allFresh } = allFreshDeps();
    const processor = new Processor(deps);
    await processor.processTask(task({ taskId: 't1', previews: [variant()] }));
    await processor.processTask(task({ taskId: 't2', previews: [variant()] }));
    assert.equal(allFresh().length, 1);
    assert.equal(
      allFresh()[0][0],
      "resize worker: task t1 of media m1 found every requested preview of pipeline 'default' already fresh — if this repeats, the API and the worker may run different image settings or pipeline versions, or resolve() was given the media without its stored original (storageRef, width, height)",
    );
    await processor.processTask(
      task({ taskId: 't3', pipeline: 'wm', previews: [variant()] }),
    );
    assert.equal(allFresh().length, 2);
    assert.match(String(allFresh()[1][0]), /task t3 .* pipeline 'wm'/);
  });

  test('no all-fresh warning on a later delivery', async () => {
    const { deps, allFresh } = allFreshDeps();
    await new Processor(deps).processTask(
      task({ attempts: 2, previews: [variant()] }),
    );
    assert.deepEqual(allFresh(), []);
  });

  test('generate() on a frozen media.original warns that it could not set the dimensions, and still returns its rows', async () => {
    const deps = processorDeps();
    const { logger, logs } = recordingLogger();
    deps.logger = logger;
    const media = mediaDoc();
    media.original = Object.freeze({ ...(media.original as Original) });
    const { created } = await new Processor(deps).generate({
      media,
      sizes: [{ width: 20, height: 20 }],
    });
    assert.equal(created.length, 1);
    assert.equal(media.original?.width, undefined);
    assert.equal(logs.warn.length, 1);
    assert.equal(
      logs.warn[0][0],
      "resize: generate() recorded the original's dimensions of media m1 in the media store but could not set them on the caller's media.original, so a same-request resolve() finds its previews stale",
    );
    assert.ok(logs.warn[0][1] instanceof TypeError);
  });

  test('a replace that fails after the append stored rows records those as stored and the rest as failed', async () => {
    const deps = processorDeps();
    const metrics = recordingMetrics();
    deps.metrics = metrics;
    const db = new Error('db');
    const appended: Preview[][] = [];
    deps.media = fakeMedia({
      load: async () => mediaDoc({ original: dims, previews: [storedRow()] }),
      appendPreviews: async (_mediaId, previews) => {
        appended.push(previews);
        return previews;
      },
      replacePreviews: async () => {
        throw db;
      },
    });
    // 20x20 is stale (unsigned), so it is replaced; 10x10 is new, so it is appended.
    await assert.rejects(
      () =>
        new Processor(deps).generate({
          media: mediaDoc({ original: dims, previews: [storedRow()] }),
          sizes: [
            { width: 20, height: 20 },
            { width: 10, height: 10 },
          ],
        }),
      (err: unknown) => err === db,
    );
    assert.deepEqual(
      appended.map((rows) => rows.map((row) => row.sizeKey)),
      [['10x10']],
    );
    const outcomes = metrics.calls
      .filter((c) => c.kind === 'timing' && c.name === 'resize.variant')
      .map((c) => [String(c.context.identity), c.labels.outcome]);
    assert.deepEqual(outcomes, [
      ['default:default:20x20:jpeg:none', 'failed'],
      ['default:default:10x10:jpeg:none', 'stored'],
    ]);
    const bytes = metrics.calls.filter(
      (c) => c.kind === 'count' && c.name === 'resize.variant.bytes',
    );
    assert.equal(bytes.length, 1);
  });

  test('eager generate() on a store without replacePreviews fails before any upload when a row is stale', async () => {
    const deps = processorDeps();
    const { storage, uploads } = makeStorage(redPng);
    deps.storage = storage;
    deps.media = {
      loadMedia: async () => null,
      appendPreviews: async (_mediaId: string, previews: Preview[]) => previews,
    } as unknown as MediaStore;
    await assert.rejects(
      () =>
        new Processor(deps).generate({
          media: mediaDoc({ original: dims, previews: [storedRow()] }),
          sizes: [{ width: 20, height: 20 }],
        }),
      {
        code: 'RESIZE_MEDIA_REPLACE_MISSING',
        message:
          'resize: the media store has no replacePreviews(mediaId, identities, rows) — a custom MediaStore needs it since 0.3.0',
      },
    );
    assert.equal(uploads.length, 0);
  });
});
