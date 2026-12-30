import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, type TestContext, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import sharp from 'sharp';
import type { Raster, SourceDecoder, SourceInfo } from './contracts/decoder.ts';
import type { ResizeStorage, StorageUploadArgs } from './contracts/storage.ts';
import { createDecoderSet, DecoderSet } from './decoderSet.ts';
import { LocalFsStorage } from './drivers/fs.ts';
import {
  type ResizeError,
  ResizeMediaError,
  ResizeOriginalError,
  ResizeSecurityError,
  ResizeSetupError,
  ResizeStorageError,
} from './errors.ts';
import { FrameworkResizer } from './framework/resizer.ts';
import { resetResizerForTests } from './resizer.ts';
import { MemoryTaskQueue, recordingMetrics } from './testHelpers/fakes.ts';
import {
  makeImageConfig,
  makeResizeConfig,
} from './testHelpers/resizeConfig.ts';
import type {
  AdoptOriginalOpts,
  DeepPartial,
  ResizeConfig,
  UploadOriginalOpts,
} from './types.d.ts';
import { Uploader } from './uploader.ts';

const flat = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#0c2238' } });
const png = await flat(32, 24).png().toBuffer();
const tiff = await flat(32, 24).tiff().toBuffer();
const webp = await flat(32, 24).webp().toBuffer();
const avif = await flat(32, 24).avif().toBuffer();
// Stored 40×20, upright 20×40.
const orientedJpeg = await flat(40, 20)
  .jpeg()
  .withMetadata({ orientation: 6 })
  .toBuffer();
// Distinct frames prevent the encoder from collapsing the animation into one frame.
const animation = sharp(
  Buffer.concat([Buffer.alloc(300, 0), Buffer.alloc(300, 255)]),
  { raw: { width: 10, height: 20, channels: 3, pageHeight: 10 } },
);
const delay = [100, 100];
const animatedGif = await animation.clone().gif({ delay }).toBuffer();
const animatedWebp = await animation.clone().webp({ delay }).toBuffer();
const svg = (attributes: string, inner = '') =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${inner}</svg>`,
  );
const smallSvg = svg('width="40" height="20"');
const somePdf = Buffer.from('%PDF-1.7 not really');
const text = Buffer.from('<html><body>not an image</body></html>');
/** Only the magic bytes: Sharp takes it for a PNG and fails with an empty message. */
const pngMagic = png.subarray(0, 8);

/** Noise, so a cut lands in image data and not in one long run of the same bytes. */
const noisy = sharp({
  create: {
    width: 400,
    height: 300,
    channels: 3,
    background: '#808080',
    noise: { type: 'gaussian', mean: 128, sigma: 60 },
  },
});
const cut = (body: Buffer) => body.subarray(0, Math.floor(body.length / 2));
const cutJpeg = cut(await noisy.clone().jpeg().toBuffer());
const cutPng = cut(await noisy.clone().png().toBuffer());
const cutGif = cut(await noisy.clone().gif().toBuffer());

const pdfInfo: SourceInfo = {
  format: 'pdf',
  contentType: 'application/pdf',
  width: 120.4,
  height: 80.6,
};
const anyRaster: Raster = {
  data: Buffer.alloc(3),
  info: { width: 1, height: 1, channels: 3 },
};

/** A host's decoder of 'pdf' that reads any bytes, with `parts` replaced. */
const pdfs = (parts: Partial<SourceDecoder> = {}) =>
  new DecoderSet([
    {
      formats: ['pdf'],
      inspect: async () => pdfInfo,
      render: async () => anyRaster,
      ...parts,
    },
  ]);
const throwing = (error: unknown) => async (): Promise<never> => {
  throw error;
};

/** Thrown values that cannot be read: each throws when printed or asked for its message. */
function unreadableValues(): unknown[] {
  const no = () => {
    throw new Error('no');
  };
  return [
    { toString: no },
    Object.defineProperty(new Error('hidden'), 'message', { get: no }),
    new Proxy(
      {},
      {
        get: no,
        has: no,
        getPrototypeOf: no,
        ownKeys: no,
        getOwnPropertyDescriptor: no,
      },
    ),
  ];
}

interface World {
  config?: DeepPartial<ResizeConfig>;
  decoders?: DecoderSet;
  storage?: Partial<ResizeStorage>;
}

/** An Uploader over storage that keeps what it is given, and publishes all but a private ref. */
function world({ config = {}, decoders, storage: over }: World = {}) {
  const uploads: StorageUploadArgs[] = [];
  const files = new Map<string, Buffer>();
  const metrics = recordingMetrics();
  const uploader = new Uploader({
    storage: {
      download: async (ref) => files.get((ref as { key: string }).key) as never,
      upload: async (args) => {
        uploads.push(args);
        files.set(args.key, Buffer.from(args.body));
        return { key: args.key, visibility: args.visibility };
      },
      publicUrl: (ref) => {
        if ((ref as { visibility?: string }).visibility === 'private') {
          throw new Error('this object is private');
        }
        return '/any';
      },
      ...over,
    },
    decoders: decoders ?? createDecoderSet(),
    metrics,
    config: makeImageConfig(config),
  });
  return { uploader, uploads, files, metrics };
}

interface Refusal {
  type?: new (...args: never[]) => ResizeError;
  code: string;
  retryable?: boolean;
  message?: string | RegExp;
  cause?: unknown;
}

/** Checks a refusal in full; it is a ResizeOriginalError that no retry can help unless it says so. */
const refusal =
  (
    {
      type = ResizeOriginalError,
      retryable = false,
      code,
      message,
      cause,
    }: Refusal,
    what = code,
  ) =>
  (err: ResizeError) => {
    assert.equal(err.constructor, type, what);
    assert.equal(err.code, code, what);
    assert.equal(err.retryable, retryable, what);
    if (typeof message === 'string') {
      assert.equal(err.message, message, what);
    } else if (message) {
      assert.match(err.message, message, what);
    }
    if (cause !== undefined) {
      assert.ok(err.cause === cause, `${what}: the cause is that very value`);
    }
    return true;
  };

const same = (error: unknown) => (err: unknown) => {
  assert.ok(err === error, 'the very error, unchanged');
  return true;
};

/** A LocalFsStorage in a directory of its own, removed after the test. */
async function localFs(t: TestContext) {
  const rootDir = await mkdtemp(join(tmpdir(), 'resize-original-'));
  const privateDir = `${rootDir}-private`;
  t.after(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(privateDir, { recursive: true, force: true });
  });
  const storage = new LocalFsStorage({ rootDir, publicBaseUrl: '/media' });
  const uploader = (config: DeepPartial<ResizeConfig> = {}) =>
    new Uploader({
      storage,
      decoders: createDecoderSet(),
      config: makeImageConfig(config),
    });
  return { rootDir, privateDir, uploader };
}

test('uploadOriginal on a Resizer stores the original and queues nothing', async (t) => {
  t.after(() => {
    resetResizerForTests();
    resetAppInstance();
  });
  setAppInstance({
    getConfig: () => makeResizeConfig({ upload: { formats: ['svg'] } }),
    getModel: () => ({}),
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  const tasks = new MemoryTaskQueue();
  const storage: ResizeStorage = {
    download: async () => png,
    upload: async ({ key }) => ({ key }),
    publicUrl: () => '',
  };
  const { format, storageRef } = await new FrameworkResizer({
    storage,
    tasks,
  }).uploadOriginal({ body: smallSvg });
  assert.equal(format, 'svg');
  assert.match(
    (storageRef as { key: string }).key,
    /^originals\/[0-9a-f]{32}\.svg$/,
  );
  assert.equal(tasks.added.length, 0);
});

describe('an original as stored', () => {
  const latin1 = Buffer.from(
    '<?xml version="1.0" encoding="ISO-8859-1"?><svg xmlns="http://www.w3.org/2000/svg" width="9" height="7"><text>é</text></svg>',
    'latin1',
  );
  const formats = ['jpeg', 'png', 'webp', 'avif', 'gif', 'svg', 'tiff', 'pdf'];

  for (const verify of ['none', 'decode'] as const) {
    test(`the bytes are stored unchanged and measured upright, and adopting them gives the same record: upload.verify '${verify}'`, async () => {
      for (const [what, body, format, contentType, width, height] of [
        ['PNG', png, 'png', 'image/png', 32, 24],
        ['EXIF-rotated JPEG', orientedJpeg, 'jpeg', 'image/jpeg', 20, 40],
        ['WebP', webp, 'webp', 'image/webp', 32, 24],
        ['AVIF', avif, 'avif', 'image/avif', 32, 24],
        ['TIFF', tiff, 'tiff', 'image/tiff', 32, 24],
        ['animated GIF', animatedGif, 'gif', 'image/gif', 10, 10],
        ['animated WebP', animatedWebp, 'webp', 'image/webp', 10, 10],
        ['SVG', smallSvg, 'svg', 'image/svg+xml', 40, 20],
        [
          'SVG in millimetres',
          svg('width="210mm" height="297mm" viewBox="0 0 210 297"'),
          'svg',
          'image/svg+xml',
          595,
          842,
        ],
        [
          'SVG with only a viewBox',
          svg('viewBox="0 0 240 100"'),
          'svg',
          'image/svg+xml',
          240,
          100,
        ],
        ['ISO-8859-1 SVG', latin1, 'svg', 'image/svg+xml', 9, 7],
        ['a host format', somePdf, 'pdf', 'application/pdf', 120, 81],
      ] as const) {
        const { uploader, uploads, files } = world({
          config: { upload: { verify, formats } },
          decoders: format === 'pdf' ? pdfs() : undefined,
        });
        const stored = await uploader.upload({
          body: new Uint8Array(body),
          visibility: 'private',
        });
        const [{ key }] = uploads;
        const extension = format === 'jpeg' ? 'jpg' : format;
        assert.match(
          key,
          new RegExp(`^originals/[0-9a-f]{32}\\.${extension}$`),
          what,
        );
        assert.deepEqual(files.get(key), body, what);
        assert.equal(uploads[0].contentType, contentType, what);
        assert.equal(uploads[0].visibility, 'private', what);
        const record = {
          storageRef: { key, visibility: 'private' },
          sourceRevision: stored.sourceRevision,
          format,
          contentType,
          size: body.length,
          width,
          height,
        };
        assert.deepEqual(stored, record, what);
        const { storageRef } = stored;
        const adopted = await uploader.adopt({ storageRef });
        assert.match(adopted.sourceRevision, /^[0-9a-f]{32}$/, what);
        assert.notEqual(adopted.sourceRevision, stored.sourceRevision, what);
        const { sourceRevision } = adopted;
        assert.deepEqual(adopted, { ...record, sourceRevision }, what);
        assert.equal(uploads.length, 1, `${what}: adoption stored nothing`);
      }
    });
  }

  test('each upload gets a key of its own, is private unless it says public, and passes its namespace on', async () => {
    const { uploader, uploads } = world();
    await uploader.upload({ body: orientedJpeg });
    await uploader.upload({
      body: orientedJpeg,
      visibility: 'public',
      namespace: 'avatars',
    });
    assert.notEqual(uploads[0].key, uploads[1].key);
    assert.deepEqual(
      uploads.map(({ visibility }) => visibility),
      ['private', 'public'],
    );
    assert.ok(!('namespace' in uploads[0]));
    assert.equal(uploads[1].namespace, 'avatars');
  });

  test('a Uint8Array from another realm is uploaded, a bare ArrayBuffer is not', async () => {
    const { uploader, files } = world();
    const body: Uint8Array = runInNewContext('Uint8Array.from(bytes)', {
      bytes: png,
    });
    assert.equal(body instanceof Uint8Array, false);
    await uploader.upload({ body });
    assert.deepEqual([...files.values()], [png]);
    await assert.rejects(
      uploader.upload({ body: body.buffer as unknown as Uint8Array }),
      refusal({ code: 'RESIZE_ORIGINAL_BODY_INVALID' }),
    );
  });

  test('any ref a driver returns is kept, a falsy one too; none is RESIZE_ORIGINAL_STORAGE_REF_INVALID', async () => {
    const returning = (ref: unknown) =>
      world({ storage: { upload: async () => ref as never } }).uploader;
    for (const ref of [0, { key: 'sha256/opaque-id', bucket: 'objects' }]) {
      assert.deepEqual(
        (await returning(ref).upload({ body: png })).storageRef,
        ref,
      );
    }
    for (const ref of [undefined, null]) {
      await assert.rejects(
        returning(ref).upload({ body: png }),
        refusal({
          type: ResizeStorageError,
          code: 'RESIZE_ORIGINAL_STORAGE_REF_INVALID',
          retryable: true,
        }),
      );
    }
  });
});

// Both calls read an original through the same steps, so each verdict is written once and asked of
// both. An upload here has `upload.verify: 'decode'`; adoption always decodes.
describe('what uploadOriginal and adoptOriginal refuse alike', () => {
  const calls = ['uploadOriginal', 'adoptOriginal'] as const;

  function call(
    verb: (typeof calls)[number],
    body: Buffer,
    { config = {}, ...rest }: World,
  ) {
    const upload: DeepPartial<ResizeConfig['upload']> = {
      verify: verb === 'uploadOriginal' ? 'decode' : 'none',
      formats: ['jpeg', 'png', 'webp', 'gif', 'svg', 'pdf'],
    };
    const { uploader, uploads, files } = world({
      config: { ...config, upload },
      ...rest,
    });
    const visibility = 'private';
    files.set('k', body);
    const result =
      verb === 'uploadOriginal'
        ? uploader.upload({ body, visibility })
        : uploader.adopt({ storageRef: { key: 'k', visibility } });
    return { result, uploads };
  }

  /** `line` is the message after the name of the call; `message` a whole message, of the decoder's. */
  type Verdict = Refusal & World & { body?: Buffer; line?: string | RegExp };

  async function refusedByBoth(verdicts: Record<string, Verdict>) {
    for (const [what, { body = somePdf, line, ...verdict }] of Object.entries(
      verdicts,
    )) {
      for (const verb of calls) {
        const { result, uploads } = call(verb, body, verdict);
        const label = `${verb}: ${what}`;
        await assert.rejects(
          result,
          (err: ResizeError) => {
            refusal(verdict, label)(err);
            if (line !== undefined) {
              const prefix = `resize ${verb}: `;
              assert.equal(err.message.slice(0, prefix.length), prefix, label);
              const rest = err.message.slice(prefix.length);
              if (typeof line === 'string') {
                assert.equal(rest, line, label);
              } else {
                assert.match(rest, line, label);
              }
            }
            return true;
          },
          label,
        );
        assert.equal(uploads.length, 0, `${label}: nothing is stored`);
      }
    }
  }

  const causeCode = async (body: Buffer, world: World = {}) => {
    const err = await call('uploadOriginal', body, world).result.catch(
      (e) => e,
    );
    return err.cause?.code;
  };

  test('bytes that are not a readable image are RESIZE_ORIGINAL_INVALID, with the line of the engine', async () => {
    const notMine = new ResizeMediaError('not mine', {
      code: 'RESIZE_SOURCE_FORMAT_UNSUPPORTED',
      retryable: false,
    });
    const code = 'RESIZE_ORIGINAL_INVALID';
    const unsupported =
      'bytes are not a supported image: Input buffer contains unsupported image format';
    const entities = Array.from(
      { length: 8 },
      (_, level) => `<!ENTITY lol${level + 1} "${`&lol${level};`.repeat(10)}">`,
    ).join('');
    const malformed = svg('width="10" height="10"', '<g>');
    await refusedByBoth({
      text: { body: text, code, line: unsupported },
      'text behind a host decoder': {
        body: text,
        code,
        line: unsupported,
        decoders: createDecoderSet([
          {
            formats: ['pdf'],
            inspect: throwing(notMine),
            render: throwing(notMine),
          },
        ]),
      },
      'XML that is no SVG': {
        body: Buffer.from('<?xml version="1.0"?><html/>'),
        code,
      },
      'a cut GIF, damage that inspect finds': {
        body: cutGif,
        code,
        line: /^bytes are not a supported image: gifload_buffer:/,
      },
      'an SVG without a size': {
        body: svg(''),
        code,
        line: /^bytes are not a supported image: .*svgload_buffer: bad dimensions/,
      },
      'malformed SVG': {
        body: malformed,
        code,
        line: /^the SVG could not be parsed: Error domain 1 code \d+/,
      },
      'an undefined entity': {
        body: svg('width="10" height="10"', '<text>&nope;</text>'),
        code,
        line: /^the SVG could not be parsed: .*Entity 'nope' not defined/,
      },
      'a billion laughs': {
        body: Buffer.from(
          `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY lol0 "lol">${entities}]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&lol8;</text></svg>`,
        ),
        code,
        line: /^the SVG could not be parsed: .*Maximum entity amplification factor exceeded/,
      },
    });
    assert.equal(await causeCode(cutGif), 'RESIZE_SOURCE_DAMAGED');
  });

  test('any other failure of a decoder is RESIZE_ORIGINAL_INSPECT_FAILED, retryable, with one short line', async () => {
    const codec =
      'heif: Error while loading plugin: Support for this compression format has not been built in';
    const verdicts: Record<string, Verdict> = {
      'an engine failure with no detail': {
        body: pngMagic,
        code: 'RESIZE_ORIGINAL_INSPECT_FAILED',
        retryable: true,
        line: 'the decoder could not read the image: the engine gave no detail',
      },
    };
    for (const [cause, detail] of [
      [new Error('timeout: 5% complete'), 'timeout: 5% complete'],
      [new Error('first line\nsecond line'), 'first line'],
      ['a plain string', 'a plain string'],
      [new Error('x'.repeat(5000)), 'x'.repeat(200)],
      // A healthy file this build cannot decode must stay retryable.
      [new Error(`Input buffer has corrupt header: ${codec}`), codec],
      // Sharp's words, from a decoder that has nothing to do with Sharp.
      [
        new Error('Input buffer contains unsupported image format'),
        'Input buffer contains unsupported image format',
      ],
      ...unreadableValues().map(
        (value) => [value, 'a thrown value that cannot be printed'] as const,
      ),
    ] as const) {
      verdicts[`${Object.keys(verdicts).length}: ${detail.slice(0, 40)}`] = {
        decoders: pdfs({ inspect: throwing(cause) }),
        code: 'RESIZE_ORIGINAL_INSPECT_FAILED',
        retryable: true,
        line: `the decoder could not read the image: ${detail}`,
        cause,
      };
    }
    await refusedByBoth(verdicts);
  });

  test('an image over a pixel limit is RESIZE_ORIGINAL_TOO_MANY_PIXELS; frames that only add up over it pass', async () => {
    const code = 'RESIZE_ORIGINAL_TOO_MANY_PIXELS';
    await refusedByBoth({
      "Sharp's own limit": {
        body: orientedJpeg,
        config: { limits: { inputPixels: 100 } },
        code,
        message: /pixel limit limits\.inputPixels \(100\)/,
      },
      'one frame of an animation': {
        body: animatedGif,
        config: { limits: { sourcePixels: 99 } },
        code,
        line: 'image 10x10x1f exceeds limits.sourcePixels (99)',
      },
      'an SVG': {
        body: svg('width="10" height="10"'),
        config: { limits: { sourcePixels: 99 } },
        code,
      },
      'an SVG over the side limit too': {
        body: svg('width="1" height="100000"'),
        config: { limits: { sourcePixels: 1000 } },
        code,
      },
    });
    for (const body of [animatedGif, animatedWebp]) {
      // Two frames of 10×10: a frame at sourcePixels, and one that fits inputPixels.
      for (const limits of [{ sourcePixels: 100 }, { inputPixels: 150 }]) {
        for (const verb of calls) {
          const { width, height } = await call(verb, body, {
            config: { limits },
          }).result;
          assert.deepEqual([width, height], [10, 10]);
        }
      }
    }
  });

  test('damage the decode finds is RESIZE_ORIGINAL_DAMAGED, judged at limits.failOn', async () => {
    const code = 'RESIZE_ORIGINAL_DAMAGED';
    await refusedByBoth({
      'a cut JPEG': {
        body: cutJpeg,
        code,
        line: 'the image is damaged: VipsJpeg: premature end of JPEG image',
      },
      'a cut PNG': {
        body: cutPng,
        code,
        line: 'the image is damaged: vipspng: libpng read error',
      },
      'damage a host decoder reports without an engine error': {
        decoders: pdfs({
          render: throwing(
            new ResizeMediaError('page 3 is cut', {
              code: 'RESIZE_SOURCE_DAMAGED',
              retryable: false,
            }),
          ),
        }),
        code,
        line: 'the image is damaged: page 3 is cut',
      },
    });
    assert.equal(await causeCode(cutJpeg), 'RESIZE_SOURCE_DAMAGED');
    const config = { limits: { failOn: 'none' } } as const;
    for (const verb of calls) {
      assert.equal(
        (await call(verb, cutJpeg, { config }).result).format,
        'jpeg',
      );
    }
  });

  test('a decode that fails without damage is RESIZE_ORIGINAL_VERIFY_FAILED, retryable', async () => {
    const unsure = Object.defineProperty(
      new ResizeMediaError('gave up', { code: 'TEST_CODE' }),
      'retryable',
      {
        get() {
          throw new Error('no');
        },
      },
    );
    const busy = new ResizeMediaError('busy', {
      code: 'TEST_CODE',
      retryable: true,
    });
    const verdicts: Record<string, Verdict> = {};
    for (const [cause, detail] of [
      [new Error('timeout: 5% complete\nmore'), 'timeout: 5% complete'],
      [busy, 'busy'],
      [unsure, 'gave up'],
      ...unreadableValues().map(
        (value) => [value, 'a thrown value that cannot be printed'] as const,
      ),
    ] as const) {
      verdicts[`${Object.keys(verdicts).length}: ${detail}`] = {
        decoders: pdfs({ render: throwing(cause) }),
        code: 'RESIZE_ORIGINAL_VERIFY_FAILED',
        retryable: true,
        line: `the decode check failed: ${detail}`,
        cause,
      };
    }
    await refusedByBoth(verdicts);
  });

  test("a decoder's own final refusal keeps its code and message, at inspect and in the decode", async () => {
    for (const [given, code] of [
      ['TEST_ENCRYPTED', 'TEST_ENCRYPTED'],
      ['RESIZE_SOURCE_TOO_LARGE', 'RESIZE_ORIGINAL_TOO_MANY_PIXELS'],
      ['RESIZE_SOURCE_METADATA_MISSING', 'RESIZE_ORIGINAL_METADATA_MISSING'],
    ]) {
      const cause = new ResizeMediaError('no key for this PDF', {
        code: given,
        retryable: false,
      });
      const verdict = { code, message: cause.message, cause };
      await refusedByBoth({
        [`${given} at inspect`]: {
          ...verdict,
          decoders: pdfs({ inspect: throwing(cause) }),
        },
        [`${given} in the decode`]: {
          ...verdict,
          decoders: pdfs({ render: throwing(cause) }),
        },
      });
    }
    const busy = new ResizeMediaError('the licence server is busy', {
      code: 'TEST_BUSY',
      retryable: true,
    });
    const notAPdf = new ResizeMediaError('not a pdf', {
      code: 'RESIZE_SOURCE_FORMAT_UNSUPPORTED',
      retryable: false,
    });
    const decoders = pdfs({ inspect: throwing(notAPdf) });
    await refusedByBoth({
      'a retryable one stays retryable': {
        decoders: pdfs({ inspect: throwing(busy) }),
        code: 'TEST_BUSY',
        retryable: true,
        message: busy.message,
      },
      'every decoder refuses the format': {
        decoders,
        code: 'RESIZE_ORIGINAL_FORMAT_UNSUPPORTED',
      },
      'an SVG no renderer can draw': {
        body: svg('width="1" height="2400000"'),
        code: 'RESIZE_SVG_DIMENSIONS_UNSUPPORTED',
      },
    });
    assert.equal(
      await causeCode(somePdf, { decoders }),
      'RESIZE_SOURCE_FORMAT_UNSUPPORTED',
    );
  });

  test('a wiring error from a decoder reaches the caller unchanged, a subclass of a host too', async () => {
    class HostWiringError extends ResizeSetupError {}
    for (const setup of [
      new ResizeSetupError('not wired', { code: 'TEST_SETUP' }),
      new HostWiringError('no licence key', { code: 'HOST_WIRING' }),
    ]) {
      for (const verb of calls) {
        for (const step of ['inspect', 'render']) {
          const decoders = pdfs({ [step]: throwing(setup) });
          await assert.rejects(
            call(verb, somePdf, { decoders }).result,
            same(setup),
          );
        }
      }
    }
    await refusedByBoth({
      'a decoder that names a format it does not list': {
        decoders: pdfs({
          inspect: async () => ({ ...pdfInfo, format: 'not-listed' }),
        }),
        type: ResizeSetupError,
        code: 'RESIZE_DECODER_INVALID',
        retryable: true,
      },
    });
  });

  test('the decode reads the first frame, once, at 16 px', async () => {
    for (const verb of calls) {
      const renders: unknown[] = [];
      const { result } = call(verb, somePdf, {
        config: { limits: { sourcePixels: 12_345 } },
        decoders: pdfs({
          render: async (bytes, box, { frames, limits, source }) => {
            renders.push([bytes, box, frames, limits.sourcePixels, source]);
            return anyRaster;
          },
        }),
      });
      await result;
      assert.deepEqual(renders, [
        [somePdf, { width: 16, height: 16 }, 1, 12_345, pdfInfo],
      ]);
    }
    // Random pixels, so each of six frames takes about a sixth of the file.
    const [frames, side] = [6, 60];
    const gif = await sharp(randomBytes(side * side * frames * 3), {
      raw: {
        width: side,
        height: side * frames,
        channels: 3,
        pageHeight: side,
      },
    })
      .gif({ delay: Array(frames).fill(100) })
      .toBuffer();
    for (const verb of calls) {
      assert.equal((await call(verb, cut(gif), {}).result).format, 'gif');
    }
  });

  test('a vector source is never decoded: an SVG by its name, a host format by `vector`', async () => {
    const render = throwing(new Error('must not render on the request path'));
    for (const info of [
      { ...pdfInfo, format: 'svg' },
      { ...pdfInfo, vector: true },
    ]) {
      const { format } = info;
      for (const verb of calls) {
        const decoders = pdfs({
          formats: [format],
          inspect: async () => info,
          render,
        });
        assert.equal(
          (await call(verb, somePdf, { decoders }).result).format,
          format,
        );
      }
    }
  });
});

describe('uploadOriginal', () => {
  test('a refusal of the upload policy is final, comes before the decode and stores nothing', async () => {
    let renders = 0;
    const decoders = pdfs({
      render: async () => {
        renders += 1;
        return anyRaster;
      },
    });
    const cases: [
      what: string,
      opts: unknown,
      upload: DeepPartial<ResizeConfig['upload']>,
      code: string,
      message: RegExp,
    ][] = [
      [
        'a string body',
        { body: 'x' },
        {},
        'RESIZE_ORIGINAL_BODY_INVALID',
        /body must be a Buffer or Uint8Array/,
      ],
      [
        'no options',
        undefined,
        {},
        'RESIZE_ORIGINAL_BODY_INVALID',
        /body must be/,
      ],
      [
        'another visibility',
        { body: png, visibility: 'x' },
        {},
        'RESIZE_ORIGINAL_VISIBILITY_INVALID',
        /visibility must be public or private/,
      ],
      [
        'no bytes',
        { body: Buffer.alloc(0) },
        {},
        'RESIZE_ORIGINAL_EMPTY',
        /body is empty/,
      ],
      [
        'over upload.maxBytes',
        { body: png },
        { maxBytes: png.length - 1 },
        'RESIZE_ORIGINAL_TOO_LARGE',
        new RegExp(`upload\\.maxBytes \\(${png.length - 1}\\)`),
      ],
      [
        'a format upload.formats leaves out',
        { body: png },
        { formats: ['jpeg'] },
        'RESIZE_ORIGINAL_FORMAT_DISABLED',
        /format png is disabled by upload\.formats/,
      ],
      [
        'an SVG upload.formats leaves out',
        { body: smallSvg },
        { formats: ['png'] },
        'RESIZE_ORIGINAL_FORMAT_DISABLED',
        /format svg/,
      ],
      [
        'a public SVG',
        { body: smallSvg, visibility: 'public' },
        { formats: ['svg'] },
        'RESIZE_ORIGINAL_SVG_PUBLIC',
        /SVG originals must be stored privately/,
      ],
    ];
    for (const [what, opts, upload, code, message] of cases) {
      const { uploader, uploads } = world({ config: { upload } });
      await assert.rejects(
        uploader.upload(opts as UploadOriginalOpts),
        refusal({ code, message }, what),
      );
      assert.equal(uploads.length, 0, what);
    }
    const host = (formats: string[]) =>
      world({ decoders, config: { upload: { verify: 'decode', formats } } });
    await assert.rejects(
      host(['png']).uploader.upload({ body: somePdf }),
      refusal({ code: 'RESIZE_ORIGINAL_FORMAT_DISABLED' }),
    );
    await assert.rejects(
      host(['pdf']).uploader.upload({ body: somePdf, visibility: 'public' }),
      refusal({
        code: 'RESIZE_ORIGINAL_PUBLIC_REFUSED',
        message: /pass visibility: 'private'/,
      }),
    );
    assert.equal(renders, 0);
  });

  test('a body of exactly the limits is stored; over limits.sourceBytes no worker could read it', async () => {
    const at = (sourceBytes: number) =>
      world({
        config: { upload: { maxBytes: png.length }, limits: { sourceBytes } },
      }).uploader.upload({ body: png });
    assert.equal((await at(png.length)).size, png.length);
    await assert.rejects(
      at(10),
      refusal({
        code: 'RESIZE_ORIGINAL_TOO_LARGE',
        message: /limits\.sourceBytes \(10\)/,
      }),
    );
  });

  test("with upload.verify 'none' a cut JPEG is stored", async () => {
    const { uploader, files } = world({
      config: { upload: { verify: 'none' } },
    });
    await uploader.upload({ body: cutJpeg });
    assert.deepEqual([...files.values()], [cutJpeg]);
  });

  test('a storage failure is RESIZE_ORIGINAL_UPLOAD_FAILED, retryable unless a ResizeError says false', async () => {
    // From a second copy of the package: the brand, not the class, says it is one.
    const copied = Object.assign(new Error('refused'), {
      [Symbol.for('@adaptivestone/framework-module-resize.error')]: true,
      code: 'RESIZE_STORAGE_NAMESPACE_INVALID',
      retryable: false,
    });
    // Another library's error with a retryable field of its own (an AWS SDK v2 4xx carries one).
    const foreign = Object.assign(new Error('4xx'), { retryable: false });
    for (const [cause, retryable] of [
      [new Error('disk full'), true],
      [new ResizeStorageError('slow down'), true],
      [copied, false],
      [foreign, true],
      ...unreadableValues().map((value) => [value, true] as const),
    ] as const) {
      const { uploader } = world({ storage: { upload: throwing(cause) } });
      await assert.rejects(
        uploader.upload({ body: png }),
        refusal({
          type: ResizeStorageError,
          code: 'RESIZE_ORIGINAL_UPLOAD_FAILED',
          retryable,
          cause,
        }),
      );
    }
  });

  test('a storage whose package is missing rejects the upload with its RESIZE_PEER_MISSING', async () => {
    const missing = new ResizeSetupError('install the package', {
      code: 'RESIZE_PEER_MISSING',
    });
    const { uploader } = world({ storage: { upload: throwing(missing) } });
    await assert.rejects(
      uploader.upload({ body: png }),
      (err) => err === missing,
    );
  });

  test('on LocalFsStorage: a private original is kept beside the public files, and a bad namespace is final', async (t) => {
    const { privateDir, uploader } = await localFs(t);
    const { storageRef } = await uploader().upload({ body: png });
    const { path } = storageRef as { path: string };
    assert.deepEqual(storageRef, { path, visibility: 'private' });
    assert.deepEqual(await readFile(join(privateDir, path)), png);
    await assert.rejects(
      uploader().upload({ body: png, namespace: '../bad' }),
      (err: ResizeStorageError) => {
        refusal({
          type: ResizeStorageError,
          code: 'RESIZE_ORIGINAL_UPLOAD_FAILED',
        })(err);
        assert.ok(err.cause instanceof ResizeSecurityError);
        assert.equal(err.cause.code, 'RESIZE_STORAGE_NAMESPACE_INVALID');
        return true;
      },
    );
  });
});

describe('uploadOriginal — accept', () => {
  test('an accept that would widen the config or is malformed is RESIZE_UPLOAD_ACCEPT_INVALID, before the bytes are read', async () => {
    const { uploader, uploads } = world({
      config: { upload: { formats: ['jpeg', 'png'] } },
    });
    const notAnObject = 'accept must be a plain object';
    const notAList = 'accept.formats must be a non-empty list of format ids';
    const unlisted = (id: string) =>
      `accept.formats holds '${id}', which upload.formats does not list`;
    const notAnInteger = (key: string) =>
      `accept.${key} must be a positive safe integer`;
    for (const [accept, message] of [
      // Allowed by the defaults, not by this config.
      [{ formats: ['gif'] }, unlisted('gif')],
      // An alias is not a format id.
      [{ formats: ['jpg'] }, unlisted('jpg')],
      [{ formats: [] }, notAList],
      [{ formats: 'png' }, notAList],
      [{ formats: ['png', 1] }, notAList],
      [{ maxBytes: 0 }, notAnInteger('maxBytes')],
      [{ maxBytes: 1.5 }, notAnInteger('maxBytes')],
      [{ maxBytes: '10' }, notAnInteger('maxBytes')],
      [{ minWidth: -1 }, notAnInteger('minWidth')],
      [{ minWidth: Number.MAX_SAFE_INTEGER + 1 }, notAnInteger('minWidth')],
      [{ minHeight: Number.NaN }, notAnInteger('minHeight')],
      // A misspelt rule fails closed: it would otherwise narrow nothing.
      [
        { minwidth: 200 },
        "accept has an unknown key 'minwidth': use formats, maxBytes, minWidth or minHeight",
      ],
      ['png', notAnObject],
      [[], notAnObject],
      [new Map([['minWidth', 200]]), notAnObject],
      [
        new (class Rules {
          minWidth = 200;
        })(),
        notAnObject,
      ],
    ] as const) {
      await assert.rejects(
        uploader.upload({ body: text, accept } as never),
        refusal({
          type: ResizeSetupError,
          code: 'RESIZE_UPLOAD_ACCEPT_INVALID',
          message: `resize uploadOriginal: ${message}`,
        }),
      );
    }
    assert.equal(uploads.length, 0);
    for (const accept of [
      undefined,
      null,
      { formats: null, maxBytes: null, minWidth: undefined, minHeight: null },
      // A plain object without a prototype is still a plain object.
      Object.assign(Object.create(null), { minWidth: 32 }),
    ]) {
      assert.equal((await uploader.upload({ body: png, accept })).width, 32);
    }
  });

  test('each rule refuses on its own, and an image at the edge of all of them passes', async () => {
    const edge = {
      formats: ['jpeg', 'png'],
      maxBytes: png.length,
      minWidth: 32,
      minHeight: 24,
    };
    const { uploader, uploads } = world();
    await uploader.upload({ body: png, accept: edge });
    const [TOO_LARGE, TOO_SMALL] = [
      'RESIZE_ORIGINAL_TOO_LARGE',
      'RESIZE_ORIGINAL_TOO_SMALL',
    ];
    const overBytes = `body exceeds accept.maxBytes (${png.length - 1})`;
    for (const [tightened, code, message] of [
      [
        { formats: ['jpeg'] },
        'RESIZE_ORIGINAL_FORMAT_DISABLED',
        'format png is not in accept.formats',
      ],
      [{ maxBytes: png.length - 1 }, TOO_LARGE, overBytes],
      [
        { minWidth: 33 },
        TOO_SMALL,
        'image 32x24 is under accept.minWidth (33)',
      ],
      [
        { minHeight: 25 },
        TOO_SMALL,
        'image 32x24 is under accept.minHeight (25)',
      ],
      // The byte limit is checked before any decode.
      [
        { formats: ['jpeg'], maxBytes: png.length - 1, minWidth: 999 },
        TOO_LARGE,
        overBytes,
      ],
    ] as const) {
      await assert.rejects(
        uploader.upload({
          body: png,
          accept: { ...edge, ...tightened } as UploadOriginalOpts['accept'],
        }),
        refusal({ code, message: `resize uploadOriginal: ${message}` }),
      );
    }
    await assert.rejects(
      uploader.upload({ body: text, accept: { maxBytes: 10 } }),
      refusal({ code: TOO_LARGE, message: /accept\.maxBytes \(10\)/ }),
    );
    assert.equal(uploads.length, 1);
    // Above upload.maxBytes it changes nothing.
    await assert.rejects(
      world({ config: { upload: { maxBytes: 8 } } }).uploader.upload({
        body: png,
        accept: { maxBytes: 1_000_000 },
      }),
      refusal({ code: TOO_LARGE, message: /upload\.maxBytes \(8\)/ }),
    );
  });

  test('the minimums count the upright size the Original records', async () => {
    const { uploader } = world({
      config: { upload: { formats: ['jpeg', 'svg'] } },
    });
    await assert.rejects(
      uploader.upload({ body: orientedJpeg, accept: { minWidth: 30 } }),
      { message: /20x40 is under accept\.minWidth \(30\)/ },
    );
    await uploader.upload({ body: orientedJpeg, accept: { minHeight: 40 } });
    // 199.6 is recorded as 200.
    const body = svg('width="199.6" height="100"');
    const { width } = await uploader.upload({
      body,
      accept: { minWidth: 200 },
    });
    assert.equal(width, 200);
    await assert.rejects(uploader.upload({ body, accept: { minWidth: 201 } }), {
      code: 'RESIZE_ORIGINAL_TOO_SMALL',
    });
  });
});

describe('adoptOriginal', () => {
  const storageRef = { key: 'k' };

  test("a driver's ResizeError passes through as the same object, under a maxBytes too", async () => {
    for (const [error, maxBytes] of [
      [
        new ResizeSecurityError('a third bucket', {
          code: 'RESIZE_S3_BUCKET_NOT_ALLOWED',
        }),
      ],
      // Not the decoder's code of this name, which an upload reads as a pixel limit.
      [
        new ResizeMediaError('over the limit', {
          code: 'RESIZE_SOURCE_TOO_LARGE',
          retryable: false,
        }),
      ],
      [
        new ResizeStorageError('gone', { code: 'RESIZE_STORAGE_NOT_FOUND' }),
        10,
      ],
    ] as const) {
      const { uploader } = world({ storage: { download: throwing(error) } });
      await assert.rejects(
        uploader.adopt({ storageRef, maxBytes }),
        same(error),
      );
    }
  });

  test('another failure to read the object, no bytes included, is RESIZE_ORIGINAL_DOWNLOAD_FAILED, retryable', async () => {
    const failed = {
      type: ResizeStorageError,
      code: 'RESIZE_ORIGINAL_DOWNLOAD_FAILED',
      retryable: true,
      message:
        'resize adoptOriginal: the object could not be read from storage',
    };
    for (const cause of [new Error('socket hang up'), ...unreadableValues()]) {
      const { uploader } = world({ storage: { download: throwing(cause) } });
      await assert.rejects(
        uploader.adopt({ storageRef }),
        refusal({ ...failed, cause }),
      );
    }
    for (const value of [
      undefined,
      null,
      'text',
      {},
      5,
      new DataView(new ArrayBuffer(1)),
      new Uint16Array(1),
    ]) {
      const { uploader } = world({
        storage: { download: async () => value as never },
      });
      await assert.rejects(uploader.adopt({ storageRef }), refusal(failed));
    }
  });

  test('without a ref, or with one JSON cannot represent, it is RESIZE_ORIGINAL_STORAGE_REF_INVALID and nothing is read', async () => {
    const read: unknown[] = [];
    const { uploader } = world({
      storage: {
        download: async (ref) => {
          read.push(ref);
          return png;
        },
      },
    });
    const refused = (message: RegExp, cause?: unknown) =>
      refusal({
        code: 'RESIZE_ORIGINAL_STORAGE_REF_INVALID',
        message,
        cause,
      });
    for (const opts of [
      undefined,
      {},
      { storageRef: null },
      { storageRef: undefined },
    ]) {
      await assert.rejects(
        uploader.adopt(opts as AdoptOriginalOpts),
        refused(/^resize adoptOriginal: storageRef is required$/),
      );
    }
    const circular: Record<string, unknown> = { key: 'k' };
    circular.self = circular;
    const no = new Error('no');
    for (const [ref, cause] of [
      [circular],
      [{ key: 1n }],
      [1n],
      [() => 'k'],
      [Symbol('k')],
      // Its JSON form is null.
      [Number.NaN],
      [{ toJSON: () => undefined }],
      [
        {
          toJSON() {
            throw no;
          },
        },
        no,
      ],
      [
        {
          get key() {
            throw no;
          },
        },
        no,
      ],
    ]) {
      await assert.rejects(
        uploader.adopt({ storageRef: ref } as never),
        refused(/^resize adoptOriginal: storageRef cannot be saved/, cause),
      );
    }
    assert.deepEqual(read, []);
    assert.equal((await uploader.adopt({ storageRef: 0 })).storageRef, 0);
    assert.deepEqual(read, [0], 'a falsy scalar is a ref');
  });

  test('the record holds the ref as JSON, which the driver is given too; a later change to the given object reaches nothing', async () => {
    const seen: unknown[] = [];
    const { uploader } = world({
      storage: {
        download: async (ref) => {
          seen.push(ref);
          return png;
        },
        publicUrl: (ref) => {
          seen.push(ref);
          throw new Error('this object is private');
        },
      },
    });
    const given = {
      key: 'k',
      namespace: undefined,
      nested: { gone: undefined, kept: 1 },
    };
    const adopted = await uploader.adopt({ storageRef: given });
    given.key = 'other';
    given.nested.kept = 2;
    const saved = { key: 'k', nested: { kept: 1 } };
    assert.deepStrictEqual(adopted.storageRef, saved);
    assert.deepStrictEqual(seen, [saved, saved]);
  });

  test('the upload policy is not applied; an empty object is RESIZE_ORIGINAL_EMPTY', async () => {
    const { uploader, files } = world({
      config: { upload: { maxBytes: 10, formats: ['jpeg'] } },
    });
    files.set('k', png);
    assert.equal((await uploader.adopt({ storageRef })).format, 'png');
    files.set('k', Buffer.alloc(0));
    await assert.rejects(
      uploader.adopt({ storageRef }),
      refusal({
        code: 'RESIZE_ORIGINAL_EMPTY',
        message: 'resize adoptOriginal: object is empty',
      }),
    );
  });

  test('a public object that must be private is refused before the decode', async () => {
    let renders = 0;
    const { uploader } = world({
      decoders: pdfs({
        render: async () => {
          renders += 1;
          return anyRaster;
        },
      }),
      storage: { download: async () => somePdf },
    });
    await assert.rejects(
      uploader.adopt({ storageRef }),
      refusal({
        code: 'RESIZE_ORIGINAL_PUBLIC_REFUSED',
        message: /^resize adoptOriginal: this 'pdf' object is public/,
      }),
    );
    assert.equal(renders, 0);
    await assert.rejects(
      world({
        storage: { download: async () => smallSvg },
      }).uploader.adopt({ storageRef }),
      refusal({
        code: 'RESIZE_ORIGINAL_SVG_PUBLIC',
        message:
          'resize adoptOriginal: this SVG object is public — move it to private storage first; SVG originals stay private',
      }),
    );
  });

  test('a Uint8Array and an ArrayBuffer of exactly the limit are adopted', async () => {
    const bytes = Uint8Array.from(png);
    for (const body of [bytes, bytes.buffer]) {
      const { uploader } = world({
        config: { limits: { sourceBytes: png.length } },
        storage: { download: async () => body as never },
      });
      const { size, format } = await uploader.adopt({ storageRef });
      assert.deepEqual([size, format], [png.length, 'png']);
    }
  });

  describe('maxBytes', () => {
    const overCall = (cap: number) =>
      refusal({
        code: 'RESIZE_ORIGINAL_TOO_LARGE',
        message: `resize adoptOriginal: object is over maxBytes (${cap})`,
      });
    /** An object of `length` bytes in a driver that refuses it by its length, or that ignores maxBytes. */
    function holding(length: number, refuses: boolean, sourceBytes: number) {
      const asked: unknown[] = [];
      const inspect = async () => {
        throw new Error('no decoder may see the bytes');
      };
      const { uploader } = world({
        config: { limits: { sourceBytes } },
        decoders: pdfs({ inspect }),
        storage: {
          download: async (_ref, opts) => {
            asked.push(opts);
            if (refuses) {
              throw new ResizeMediaError('over limits.sourceBytes', {
                code: 'RESIZE_SOURCE_TOO_LARGE',
                retryable: false,
              });
            }
            return new Uint8Array(length);
          },
        },
      });
      return { uploader, asked };
    }

    test('it lowers limits.sourceBytes and never raises it; an object of exactly the cap is adopted', async () => {
      const limit = png.length + 10;
      const asked: unknown[] = [];
      const { uploader } = world({
        config: { limits: { sourceBytes: limit } },
        storage: {
          download: async (_ref, opts) => {
            asked.push(opts?.maxBytes);
            return png;
          },
        },
      });
      for (const maxBytes of [undefined, png.length, limit, 2 ** 40]) {
        await uploader.adopt({ storageRef, maxBytes });
      }
      assert.deepEqual(asked, [limit, png.length, limit, limit]);
    });

    test("an object over the call's own cap is RESIZE_ORIGINAL_TOO_LARGE naming it, on a driver that ignores it too", async () => {
      for (const refuses of [true, false]) {
        // Over the call's cap alone, then over limits.sourceBytes too.
        for (const length of [500, 5000]) {
          const { uploader, asked } = holding(length, refuses, 1000);
          await assert.rejects(
            uploader.adopt({ storageRef, maxBytes: 100 }),
            overCall(100),
          );
          assert.deepEqual(asked, [{ maxBytes: 100 }]);
        }
      }
    });

    test('an object over limits.sourceBytes is RESIZE_SOURCE_TOO_LARGE when the call sets no lower cap', async () => {
      for (const refuses of [true, false]) {
        for (const maxBytes of [undefined, 10, 11]) {
          const { uploader } = holding(11, refuses, 10);
          await assert.rejects(
            uploader.adopt({ storageRef, maxBytes }),
            refusal({
              type: ResizeMediaError,
              code: 'RESIZE_SOURCE_TOO_LARGE',
              message: refuses
                ? 'over limits.sourceBytes'
                : 'resize adoptOriginal: object is 11 bytes, over limits.sourceBytes (10)',
            }),
          );
        }
      }
    });

    test('an invalid value is RESIZE_ADOPT_MAX_BYTES_INVALID, and nothing is read', async () => {
      const { uploader, asked } = holding(1, false, 10);
      for (const maxBytes of [
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        2 ** 53,
        '100',
        null,
        {},
      ]) {
        await assert.rejects(
          uploader.adopt({ storageRef, maxBytes } as never),
          refusal({
            type: ResizeSetupError,
            code: 'RESIZE_ADOPT_MAX_BYTES_INVALID',
            message: /maxBytes must be a positive safe integer/,
          }),
        );
      }
      assert.deepEqual(asked, []);
    });

    test('on LocalFsStorage a file over it, or over limits.sourceBytes, is not read', async (t) => {
      const { privateDir, uploader } = await localFs(t);
      await mkdir(privateDir, { recursive: true });
      const file = (path: string) => ({ path, visibility: 'private' });
      await writeFile(join(privateDir, 'huge.mp4'), '');
      // Sparse and over 2 GiB: readFile would reject with ERR_FS_FILE_TOO_LARGE, so the code proves stat refused it.
      await truncate(join(privateDir, 'huge.mp4'), 3 * 1024 ** 3);
      const huge = file('huge.mp4');
      await assert.rejects(
        uploader().adopt({ storageRef: huge, maxBytes: 1024 }),
        overCall(1024),
      );
      await assert.rejects(
        uploader().adopt({ storageRef: huge }),
        refusal({ type: ResizeMediaError, code: 'RESIZE_SOURCE_TOO_LARGE' }),
      );
      await writeFile(join(privateDir, 'a.png'), png);
      const small = file('a.png');
      const { size } = await uploader().adopt({
        storageRef: small,
        maxBytes: png.length,
      });
      assert.equal(size, png.length);
      await assert.rejects(
        uploader().adopt({ storageRef: small, maxBytes: png.length - 1 }),
        overCall(png.length - 1),
      );
    });
  });

  test('on LocalFsStorage what an upload stored, or a file already there, is adopted in place; its visibility says what is public', async (t) => {
    const { rootDir, privateDir, uploader } = await localFs(t);
    for (const [body, visibility] of [
      [png, 'private'],
      [png, 'public'],
      [smallSvg, 'private'],
    ] as const) {
      const namespace = 'avatars';
      const stored = await uploader({
        upload: { formats: ['png', 'svg'] },
      }).upload({ body, visibility, namespace });
      const { path } = stored.storageRef as { path: string };
      assert.deepEqual(stored.storageRef, { path, visibility, namespace });
      const adopted = await uploader().adopt(stored);
      const { sourceRevision } = adopted;
      assert.deepEqual(adopted, { ...stored, sourceRevision });
    }
    for (const dir of [rootDir, privateDir]) {
      await mkdir(join(dir, 'legacy'), { recursive: true });
      await writeFile(join(dir, 'legacy', 'a.svg'), smallSvg);
    }
    const legacy = { path: 'legacy/a.svg', visibility: 'private' };
    const adopted = await uploader().adopt({
      storageRef: { ...legacy, namespace: undefined },
    });
    assert.deepStrictEqual(adopted.storageRef, legacy);
    assert.deepEqual([adopted.width, adopted.height], [40, 20]);
    await assert.rejects(
      uploader().adopt({ storageRef: { ...legacy, visibility: 'public' } }),
      refusal({ code: 'RESIZE_ORIGINAL_SVG_PUBLIC' }),
    );
    // Local paths are filesystem paths, and stay strict: a host copies such a file to a new name.
    await assert.rejects(
      uploader().adopt({
        storageRef: { path: 'legacy/my cat.jpg', visibility: 'private' },
      }),
      { code: 'RESIZE_STORAGE_KEY_INVALID', retryable: false },
    );
  });
});

test('each upload and each adoption is timed with its outcome; only an upload counts bytes', async () => {
  const started = performance.now();
  const { uploader, metrics } = world();
  const { storageRef } = await uploader.upload({ body: png });
  await assert.rejects(uploader.upload({ body: Buffer.alloc(0) }));
  await uploader.adopt({ storageRef });
  await assert.rejects(uploader.adopt({} as AdoptOriginalOpts));
  // A rejection that is no module error is recorded without a code.
  const hostile = new Error('hostile');
  await assert.rejects(
    uploader.adopt({
      get storageRef(): never {
        throw hostile;
      },
    }),
    same(hostile),
  );
  assert.deepEqual(
    metrics.calls.map(({ kind, name, labels }) => [kind, name, labels]),
    [
      ['timing', 'resize.upload', { outcome: 'stored', format: 'png' }],
      ['count', 'resize.upload.bytes', { format: 'png' }],
      [
        'timing',
        'resize.upload',
        { outcome: 'rejected', code: 'RESIZE_ORIGINAL_EMPTY' },
      ],
      ['timing', 'resize.adopt', { outcome: 'adopted', format: 'png' }],
      [
        'timing',
        'resize.adopt',
        { outcome: 'rejected', code: 'RESIZE_ORIGINAL_STORAGE_REF_INVALID' },
      ],
      ['timing', 'resize.adopt', { outcome: 'rejected' }],
    ],
  );
  const elapsed = performance.now() - started;
  for (const { kind, value } of metrics.calls) {
    assert.ok(
      kind === 'count' ? value === png.length : value >= 0 && value <= elapsed,
      `${kind} ${value}`,
    );
  }
});

test('the default settings refuse a cut file and an SVG', async () => {
  const { uploader, uploads } = world();
  for (const [body, code] of [
    [cutJpeg, 'RESIZE_ORIGINAL_DAMAGED'],
    [svg('width="10" height="10"'), 'RESIZE_ORIGINAL_FORMAT_DISABLED'],
  ] as const) {
    await assert.rejects(uploader.upload({ body }), { code });
  }
  assert.equal(uploads.length, 0);
});
