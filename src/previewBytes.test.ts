// The files a render writes. Each case spells out, with Sharp itself, the expected resize and encode chain
// for each profile, and compares its bytes with what inline profile ensure uploads. Both sides run in one process on
// one Sharp, so a Sharp upgrade moves them together: bytes that differ mean the module's chain
// changed. An `assert.equal` on a size pins Sharp's own rounding, so an upgrade can fail those alone.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import sharp, {
  type FormatEnum,
  type OutputInfo,
  type OutputOptions,
  type Sharp,
  type SharpOptions,
} from 'sharp';
import type { DecodeBox, Raster, RasterInfo } from './contracts/decoder.ts';
import type { Pipeline } from './contracts/pipeline.ts';
import { rasterToSharp, sharpToRaster } from './engines/sharpRaster.ts';
import { processorOf } from './resizer.ts';
import { MemoryTaskQueue, refKey } from './testHelpers/fakes.ts';
import { createdRows, profileWorld } from './testHelpers/profileWorld.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type { ProfileGeometry } from './types.d.ts';

sharp.concurrency(1); // AVIF bytes depend on the thread count; a test file has its own process

const config = makeImageConfig({
  upload: { formats: ['jpeg', 'png', 'webp', 'avif', 'gif', 'svg'] },
  animated: true,
  encode: {
    formats: {
      jpeg: { quality: 88, mozjpeg: true, chromaSubsampling: '4:2:0' },
      webp: { quality: 82, effort: 2 },
      png: {},
      avif: { quality: 64, effort: 2 },
      gif: { loop: 5 }, // host options beat the source's timing
      tiff: {},
    },
  },
});
const { limits, encode } = config;
const timeout = { seconds: limits.processingTimeoutSeconds };
const ALL = ['jpeg', 'webp', 'png', 'avif'];
const STILL = ['jpeg', 'webp'];

interface Geometry {
  width: number;
  height: number;
  fit: 'fill' | 'cover';
  sharpen: boolean;
}

const input = ({ data, info }: Raster): [Buffer, SharpOptions] => {
  const { width, height, channels, frames = 1 } = info;
  const raw = {
    width,
    height: height * frames,
    channels,
    ...(frames > 1 ? { pageHeight: height } : {}),
  };
  return [data, { raw, limitInputPixels: width * height * frames }];
};

async function rawOf(img: Sharp): Promise<Raster> {
  const { data, info } = await img
    .timeout(timeout)
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true });
  return {
    data,
    info: {
      width: info.width,
      height: info.height,
      channels: info.channels as RasterInfo['channels'],
    },
  };
}

function resizedAsBefore(frame: Raster, g: Geometry): Promise<Raster> {
  const img = sharp(...input(frame))
    .resize(g.width, g.height, { fit: g.fit, position: 'center' })
    .toColorspace('srgb');
  return rawOf(g.sharpen ? img.sharpen() : img);
}

function encodedAsBefore(raster: Raster, format: string): Promise<Buffer> {
  const { channels, frames = 1, delay, loop } = raster.info;
  const img = sharp(...input(raster));
  const flat =
    (channels === 2 || channels === 4) &&
    encode.flatten.formats.includes(format);
  const options = {
    ...(frames > 1 ? { delay, loop } : {}),
    ...encode.formats[format],
  } as OutputOptions;
  return (flat ? img.flatten({ background: encode.flatten.background }) : img)
    .toFormat(format as keyof FormatEnum, options)
    .timeout(timeout)
    .toBuffer();
}

/** Fixed photo-like pixels: gradients and a little noise; the fourth channel is half transparent. */
function pixels(width: number, height: number, channels: 1 | 3 | 4): Buffer {
  const data = Buffer.alloc(width * height * channels);
  let seed = 12345;
  for (let i = 0; i < data.length; i++) {
    const c = i % channels;
    const x = Math.floor(i / channels) % width;
    const y = Math.floor(i / channels / width);
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    data[i] =
      c === 3
        ? x < width / 2
          ? 128
          : 255
        : 128 +
          60 * Math.sin(x / 17 + c) +
          50 * Math.cos(y / 23 - c) +
          ((seed >> 16) & 15);
  }
  return data;
}
const image = (width: number, height: number, channels: 1 | 3 | 4): Sharp =>
  sharp(pixels(width, height, channels), { raw: { width, height, channels } });

const jpegOf = (width: number, height: number): Promise<Buffer> =>
  image(width, height, 3).jpeg({ quality: 90 }).toBuffer();
const jpeg1024 = await jpegOf(1024, 683);
const jpeg1200 = await jpegOf(1200, 800);

/** The files an inline ensure commits, addressed by named profile and format. */
async function uploaded(
  body: Buffer,
  geometries: Record<string, ProfileGeometry>,
  formats: string[],
  pipeline: Pipeline = {},
) {
  const profiles = Object.fromEntries(
    Object.entries(geometries).map(([name, geometry]) => [
      name,
      { ...geometry, formats },
    ]),
  );
  const world = await profileWorld({
    body,
    profiles,
    config,
    pipelines: { default: pipeline },
  });
  const result = (
    await world.images.ensure('m', Object.keys(profiles), {
      mode: 'inline',
    })
  ).results;
  assert.ok(result.every((row) => row.status === 'created'));
  return new Map(
    createdRows(result).map((row) => [
      `${row.sizeKey.slice(1)}:${row.format}`,
      world.files.get((row.storageRef as { key: string }).key) as Buffer,
    ]),
  );
}

/**
 * The decode of 0.3.0. Its `failOn: 'none'` is `limits.failOn` since 0.4.0; every source here is
 * healthy, so the level changes no byte.
 */
async function decoded(
  bytes: Buffer,
  box: DecodeBox,
  frames = 1,
): Promise<Raster> {
  const img = sharp(bytes, {
    failOn: 'none',
    sequentialRead: true,
    limitInputPixels: limits.inputPixels,
    pages: frames,
  });
  const { data, info } = await rawOf(
    (frames === 1 ? img.rotate() : img)
      .resize(box.width, box.height, {
        fit: 'outside',
        withoutEnlargement: true,
      })
      .toColorspace('srgb'),
  );
  return { data, info: { ...info, height: info.height / frames } };
}

async function assertSame(
  files: Map<string, Buffer>,
  key: string,
  raster: Raster,
  formats: string[],
) {
  for (const format of formats) {
    const actual = files.get(`${key}:${format}`);
    assert.ok(
      actual,
      `no file for ${key}:${format}; have ${[...files.keys()].join(' ')}`,
    );
    const expected = await encodedAsBefore(raster, format);
    assert.ok(
      actual.equals(expected),
      `${key}:${format}: ${actual.length} bytes differ from the chain's ${expected.length}`,
    );
  }
}

const fill = (width: number, height: number): Geometry => ({
  width,
  height,
  fit: 'fill',
  sharpen: false,
});
const cover = (width: number, height: number): Geometry => ({
  width,
  height,
  fit: 'cover',
  sharpen: true,
});

for (const kind of ['jpeg', 'cropped PNG', 'svg'] as const) {
  test(`${kind}: one profile produces the same pixels alone, in a batch, and with a cached sibling`, async () => {
    const body =
      kind === 'svg'
        ? Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="540"><circle cx="312" cy="259" r="211" fill="red"/></svg>',
          )
        : kind === 'jpeg'
          ? await image(401, 309, 3).jpeg().toBuffer()
          : await image(401, 309, 4).png().toBuffer();
    const queue = new MemoryTaskQueue();
    const world = await profileWorld({
      body,
      queue,
      config,
      profiles: {
        card: { mode: 'cover', width: 67, height: 51, formats: ['png'] },
        large: { mode: 'inside', width: 215, formats: ['png'] },
      },
      pipelines:
        kind === 'cropped PNG'
          ? {
              default: {
                beforeSteps: [
                  (r) =>
                    sharpToRaster(
                      rasterToSharp(r).extract({
                        left: 5,
                        top: 10,
                        width: 263,
                        height: 270,
                      }),
                    ),
                ],
              },
            }
          : undefined,
    });
    const { images, doc, files } = world;
    async function card() {
      const row = doc.previews?.find((p) => p.sizeKey === '@card');
      assert.ok(row);
      assert.deepEqual([row.actualWidth, row.actualHeight], [67, 51]);
      const bytes = files.get(refKey(row.storageRef));
      assert.ok(bytes);
      return {
        sig: row.encodeSig,
        pixels: await sharp(bytes).raw().toBuffer(),
      };
    }
    const inline = { mode: 'inline' } as const;
    assert.ok((await images.ensure('m', 'card', inline)).ready);
    const single = await card();
    await images.invalidate({ mediaId: 'm' });
    assert.ok((await images.ensure('m', ['large', 'card'], inline)).ready);
    assert.deepEqual(await card(), single);
    await images.invalidate({ mediaId: 'm' });
    assert.ok((await images.ensure('m', ['card', 'large'])).ok);
    const task = await queue.claim('default', 60000);
    assert.ok(task);
    assert.ok((await images.ensure('m', 'large', inline)).ready);
    assert.equal((await processorOf(images).processTask(task)).rendered, 1);
    assert.deepEqual(await card(), single);
  });
}

// An SVG preview at `width`, alone in its catalog or beside an enlarged profile.
function svgPreview(
  inner: string,
  [w, h]: readonly [number | string, number | string],
  width: number,
  enlarged?: number,
): Promise<{ data: Buffer; info: OutputInfo }> {
  return svgPreviewOf(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${inner}</svg>`,
    width,
    enlarged,
  );
}

async function svgPreviewOf(
  svg: string,
  width: number,
  enlarged?: number,
  requested = ['small'],
): Promise<{ data: Buffer; info: OutputInfo }> {
  const { images, doc, files } = await profileWorld({
    body: Buffer.from(svg),
    config,
    profiles: {
      small: { mode: 'inside', width, formats: ['png'] },
      ...(enlarged === undefined
        ? {}
        : {
            large: {
              mode: 'inside',
              width: enlarged,
              upscale: true,
              formats: ['png'],
            },
          }),
    },
  });
  assert.ok((await images.ensure('m', requested, { mode: 'inline' })).ready);
  const row = doc.previews?.find((p) => p.sizeKey === '@small');
  const bytes = files.get(refKey(row?.storageRef));
  assert.ok(bytes);
  return sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

const unsized =
  '<!-- <svg viewBox="0 0 1 1"> --><rect width="100" height="60"/><circle cx="310" cy="166" r="50" fill="#003366"/>';

// Each waits for render processes, so they run at one time.
describe('an SVG', { concurrency: true }, () => {
  test('an SVG background reaches every edge of a preview, alone and beside an enlarged profile', async () => {
    for (const [size, width, enlarged] of [
      [[300, 200], 64],
      [[1000, 500], 320],
      [[1200, 630], 100],
      [[401, 309], 100],
      [[300, 200], 100, 1000],
    ] as const) {
      const { data } = await svgPreview(
        '<rect width="100%" height="100%" fill="#003366"/>',
        size,
        width,
        enlarged,
      );
      const alphas = new Set(data.filter((_, i) => i % 4 === 3));
      assert.deepEqual([...alphas], [255], `${size} at ${width}, ${enlarged}`);
    }
  });

  // An SVG has 72 dpi at its own size. Beside the enlarged profile it is drawn at a higher density.
  for (const [what, one, other] of [
    [
      'a shape sized in inches is drawn as in pixels',
      ['<rect width="5in" height="3in"/>', [1000, 500]],
      ['<rect width="360" height="216"/>', [1000, 500]],
    ],
    [
      'an SVG sized in inches is drawn as in pixels',
      ['<circle cx="50%" cy="50%" r="1in" fill="#003366"/>', ['5in', '3in']],
      ['<circle cx="50%" cy="50%" r="1in" fill="#003366"/>', [360, 216]],
    ],
    [
      'an SVG without a viewBox or a size of its own keeps its whole drawing',
      [unsized, ['100%', '100%']],
      [unsized, [360, 216]],
    ],
  ] as const) {
    test(`${what}, alone and beside an enlarged profile`, async () => {
      const [alone, beside, expected] = await Promise.all([
        svgPreview(one[0], one[1], 90),
        svgPreview(one[0], one[1], 90, 2000),
        svgPreview(other[0], other[1], 90, 2000),
      ]);
      assert.deepEqual(
        [beside.info.width, beside.info.height],
        [expected.info.width, expected.info.height],
      );
      assert.ok(beside.data.equals(expected.data), 'beside');
      assert.ok(alone.data.equals(beside.data), 'alone');
    });
  }

  test('an SVG preview does not depend on an enlarged profile of its pipeline', async () => {
    // decoders/svg.test.ts draws other markup: a clip path, a style, a DOCTYPE, a moved viewBox.
    const icon =
      '<rect x="10" y="10" width="80" height="80" fill="none" stroke="#000" stroke-width="2" vector-effect="non-scaling-stroke"/>';
    for (const root of ['', ' transform="translate(50 0)"']) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100"${root}>${icon}</svg>`;
      const [alone, batch] = await Promise.all([
        svgPreviewOf(svg, 50),
        svgPreviewOf(svg, 50, 1000, ['large', 'small']),
      ]);
      assert.ok(batch.data.equals(alone.data), svg);
    }
  });
});

test('no steps, a JPEG: width, height, cover and fit sizes', async () => {
  const bytes = await jpegOf(500, 333);
  const files = await uploaded(
    bytes,
    {
      '160w': { mode: 'inside', width: 160 },
      '100h': { mode: 'inside', height: 100 },
      '100x100': { mode: 'cover', width: 100, height: 100 },
      fit: { mode: 'inside', width: 2000, height: 1200 },
    },
    ALL,
  );
  const base = await decoded(bytes, { width: 500, height: 333 });
  for (const [key, size] of [
    ['160w', fill(160, 107)],
    ['100h', fill(150, 100)],
    ['100x100', cover(100, 100)],
  ] as const) {
    await assertSame(files, key, await resizedAsBefore(base, size), ALL);
  }
  await assertSame(files, 'fit', base, ALL);
});

test('no steps, one small size: the decoder shrinks to its box', async () => {
  const files = await uploaded(
    jpeg1024,
    { '620w': { mode: 'inside', width: 620 } },
    STILL,
  );
  await assertSame(
    files,
    '620w',
    await resizedAsBefore(
      await decoded(jpeg1024, { width: 621, height: 414 }),
      fill(620, 414),
    ),
    STILL,
  );
});

test('no steps, a portrait JPEG: cover crops top and bottom, on a box that rounds', async () => {
  // Box 19×26 on 60×80, a shrink of more than 2: the fit decides 26 over 25, and the JPEG loader
  // shrinks on load.
  const bytes = await jpegOf(60, 80);
  const files = await uploaded(
    bytes,
    { '19x19': { mode: 'cover', width: 19, height: 19 } },
    STILL,
  );
  const base = await decoded(bytes, { width: 19, height: 26 });
  assert.equal(base.info.height, 26);
  await assertSame(
    files,
    '19x19',
    await resizedAsBefore(base, cover(19, 19)),
    STILL,
  );
});

test('no steps, an EXIF-rotated JPEG comes out upright', async () => {
  const bytes = await image(80, 60, 3)
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 90 })
    .toBuffer();
  const files = await uploaded(
    bytes,
    { '45w': { mode: 'inside', width: 45 } },
    STILL,
  );
  const base = await decoded(bytes, { width: 45, height: 60 });
  assert.equal(base.info.height, 60);
  await assertSame(
    files,
    '45w',
    await resizedAsBefore(base, fill(45, 60)),
    STILL,
  );
});

test('no steps, a transparent PNG: JPEG is flattened, the others keep alpha', async () => {
  const bytes = await image(320, 240, 4).png().toBuffer();
  const files = await uploaded(
    bytes,
    {
      '160w': { mode: 'inside', width: 160 },
      '100x100': { mode: 'cover', width: 100, height: 100 },
      fit: { mode: 'inside', width: 2000, height: 1200 },
    },
    ALL,
  );
  const base = await decoded(bytes, { width: 320, height: 240 });
  for (const [key, size] of [
    ['160w', fill(160, 120)],
    ['100x100', cover(100, 100)],
  ] as const) {
    await assertSame(files, key, await resizedAsBefore(base, size), ALL);
  }
  await assertSame(files, 'fit', base, ALL);
});

test('no steps, a grey PNG comes out as colour', async () => {
  const bytes = await image(640, 480, 1).png().toBuffer();
  const files = await uploaded(
    bytes,
    { '320w': { mode: 'inside', width: 320 } },
    STILL,
  );
  await assertSame(
    files,
    '320w',
    await resizedAsBefore(
      await decoded(bytes, { width: 320, height: 240 }),
      fill(320, 240),
    ),
    STILL,
  );
});

test('no steps, a small source keeps its own size and is not resized', async () => {
  const bytes = await jpegOf(150, 100);
  const files = await uploaded(
    bytes,
    { '300x300': { mode: 'inside', width: 300, height: 300 } },
    STILL,
  );
  await assertSame(
    files,
    '300x300',
    await decoded(bytes, { width: 150, height: 100 }),
    STILL,
  );
});

test('a GIF first frame has the same pixels with or without an animated sibling', async () => {
  const frame = pixels(129, 189, 4);
  const body = await sharp(Buffer.concat([frame, Buffer.alloc(frame.length)]), {
    raw: { width: 129, height: 378, pageHeight: 189, channels: 4 },
  })
    .gif({ delay: [100, 120] })
    .toBuffer();
  const { images, files, doc } = await profileWorld({
    body,
    config,
    profiles: {
      still: { mode: 'inside', width: 23, formats: ['png'] },
      motion: { mode: 'inside', width: 80, formats: ['webp'] },
    },
  });
  async function firstFrame(names: string[]) {
    assert.ok((await images.ensure('m', names)).ready);
    const row = doc.previews?.find((p) => p.sizeKey === '@still');
    assert.ok(row);
    const bytes = files.get(refKey(row.storageRef));
    assert.ok(bytes);
    return sharp(bytes).raw().toBuffer();
  }
  const single = await firstFrame(['still']);
  await images.invalidate({ mediaId: 'm' });
  const batch = await firstFrame(['motion', 'still']);
  assert.ok(batch.equals(single));
});

test('no steps, an animation: WebP and GIF keep the frames, JPEG gets the first', async () => {
  const frame = (red: number): Buffer => {
    const data = pixels(64, 48, 3);
    for (let i = 0; i < data.length; i += 3) {
      data[i] = red;
    }
    return data;
  };
  const stack = Buffer.concat([frame(255), frame(128), frame(0)]);
  const bytes = await sharp(stack, {
    raw: { width: 64, height: 144, channels: 3, pageHeight: 48 },
  })
    .gif({ delay: [100, 200, 300], loop: 3 })
    .toBuffer();
  const files = await uploaded(
    bytes,
    { '32w': { mode: 'inside', width: 32 } },
    ['webp', 'gif', 'jpeg'],
  );
  // Sample each frame independently from its native pixels.
  const base = await decoded(bytes, { width: 64, height: 48 }, 3);
  const { width, height, channels } = base.info;
  const frameBytes = width * height * channels;
  const frames: Raster[] = [];
  for (let i = 0; i < 3; i++) {
    const data = base.data.subarray(i * frameBytes, (i + 1) * frameBytes);
    frames.push(
      await resizedAsBefore(
        { data, info: { width, height, channels } },
        fill(32, 24),
      ),
    );
  }
  const animated = {
    data: Buffer.concat(frames.map((f) => f.data)),
    info: { ...frames[0].info, frames: 3, delay: [100, 200, 300], loop: 3 },
  };
  await assertSame(files, '32w', animated, ['webp', 'gif']);
  await assertSame(files, '32w', frames[0], ['jpeg']);
});

test('no steps, an animation at its own size keeps its frames; other formats get the first', async () => {
  const stack = Buffer.concat([
    pixels(64, 48, 3),
    pixels(64, 48, 3).reverse(),
    pixels(64, 48, 3),
  ]);
  const bytes = await sharp(stack, {
    raw: { width: 64, height: 144, channels: 3, pageHeight: 48 },
  })
    .gif({ delay: [100, 200, 300], loop: 3 })
    .toBuffer();
  const files = await uploaded(
    bytes,
    { fit: { mode: 'inside', width: 2000, height: 1200 } },
    ['webp', 'gif', 'avif', 'png', 'tiff'],
  );
  const base = await decoded(bytes, { width: 64, height: 48 }, 3);
  await assertSame(
    files,
    'fit',
    {
      data: base.data,
      info: { ...base.info, frames: 3, delay: [100, 200, 300], loop: 3 },
    },
    ['webp', 'gif'],
  );
  const { width, height, channels } = base.info;
  await assertSame(
    files,
    'fit',
    {
      data: base.data.subarray(0, width * height * channels),
      info: { width, height, channels },
    },
    ['avif', 'png', 'tiff'],
  );
});

test('no steps, a large photo: inside scales down to its profile box, not sharpened', async () => {
  // `{ width: 1200 }` keeps the decode at full size: a fit alone is decoded at the fit's own size,
  // and the resize never runs. The height decides: the width alone would allow 1000×667.
  const files = await uploaded(
    jpeg1200,
    {
      fit: { mode: 'inside', width: 1000, height: 600 },
      '1200w': { mode: 'inside', width: 1200 },
    },
    STILL,
  );
  const base = await decoded(jpeg1200, { width: 1200, height: 800 });
  await assertSame(
    files,
    'fit',
    await resizedAsBefore(base, fill(900, 600)),
    STILL,
  );
});

test('no steps, a small source: a width-only size and a one-side box enlarge', async () => {
  const bytes = await jpegOf(100, 60);
  const files = await uploaded(
    bytes,
    {
      '200w': { mode: 'inside', width: 200, upscale: true },
      '80x80': { mode: 'cover', width: 80, height: 80, upscale: true },
    },
    STILL,
  );
  const base = await decoded(bytes, { width: 100, height: 60 });
  await assertSame(
    files,
    '200w',
    await resizedAsBefore(base, fill(200, 120)),
    STILL,
  );
  await assertSame(
    files,
    '80x80',
    await resizedAsBefore(base, cover(80, 80)),
    STILL,
  );
});

test('beforeSteps: the reduction to the box scales both axes by one factor', async () => {
  const identity = { beforeSteps: [async (r: Raster) => r] };
  let files = await uploaded(
    jpeg1024,
    { '620w': { mode: 'inside', width: 620 } },
    STILL,
    identity,
  );
  let source = await decoded(jpeg1024, { width: 1024, height: 683 });
  let reduced = await rawOf(
    sharp(...input(source))
      .resize(621, 414, { fit: 'outside' })
      .toColorspace('srgb'),
  );
  await assertSame(
    files,
    '620w',
    await resizedAsBefore(reduced, fill(620, 414)),
    STILL,
  );

  files = await uploaded(
    jpeg1200,
    { '3x199': { mode: 'cover', width: 3, height: 199 } },
    ['webp'],
    identity,
  );
  source = await decoded(jpeg1200, { width: 1200, height: 800 });
  reduced = await rawOf(
    sharp(...input(source))
      .resize(299, 199, { fit: 'outside' })
      .toColorspace('srgb'),
  );
  await assertSame(
    files,
    '3x199',
    await resizedAsBefore(reduced, cover(3, 199)),
    ['webp'],
  );
});

test("beforeSteps: a side Sharp's outside fit rounds its own way keeps Sharp's size", async () => {
  // Box 19×26 on 60×80 is exact on the height and a half on the width (19.5): Sharp gives 19×26,
  // where Math.round gives 20×26. The same happens on 4032×3024 with { width: 1033 }.
  const identity = { beforeSteps: [async (r: Raster) => r] };
  const portrait = await jpegOf(60, 80);
  const files = await uploaded(
    portrait,
    { '19w': { mode: 'inside', width: 19 } },
    STILL,
    identity,
  );
  const source = await decoded(portrait, { width: 60, height: 80 });
  const reduced = await rawOf(
    sharp(...input(source))
      .resize(19, 26, { fit: 'outside' })
      .toColorspace('srgb'),
  );
  assert.equal(reduced.info.width, 19);
  assert.equal(reduced.info.height, 26);
  await assertSame(
    files,
    '19w',
    await resizedAsBefore(reduced, fill(19, 25)),
    STILL,
  );
});
