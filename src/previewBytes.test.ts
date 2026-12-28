// The files a render writes. Each case spells out, with Sharp itself, the expected resize and encode chain
// for each profile, and compares its bytes with what inline profile ensure uploads. Both sides run in one process on
// one Sharp, so a Sharp upgrade moves them together: bytes that differ mean the module's chain
// changed. An `assert.equal` on a size pins Sharp's own rounding, so an upgrade can fail those alone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('an SVG shape sized in inches keeps its size in a preview, alone and beside an enlarged profile', async () => {
  // 5in × 3in is 360 × 216 at the 72 dpi an SVG has at its own size.
  for (const enlarged of [undefined, 2000]) {
    const at = (rect: string) =>
      svgPreview(`<rect ${rect}/>`, [1000, 500], 100, enlarged);
    const inches = await at('width="5in" height="3in"');
    const pixels = await at('width="360" height="216"');
    assert.ok(inches.data.equals(pixels.data), `beside ${enlarged}`);
  }
});

test('an SVG sized in inches gives the preview of the same SVG in pixels, alone and beside an enlarged profile', async () => {
  const inner = '<circle cx="50%" cy="50%" r="1in" fill="#003366"/>';
  for (const enlarged of [undefined, 2000]) {
    const inches = await svgPreview(inner, ['5in', '3in'], 100, enlarged);
    const pixels = await svgPreview(inner, [360, 216], 100, enlarged);
    assert.deepEqual([inches.info.width, inches.info.height], [100, 60]);
    assert.ok(inches.data.equals(pixels.data), `beside ${enlarged}`);
  }
});

test('an SVG without a viewBox or a size of its own keeps its whole drawing, alone and beside an enlarged profile', async () => {
  const drawing =
    '<!-- <svg viewBox="0 0 1 1"> --><rect width="100" height="60"/><circle cx="310" cy="166" r="50" fill="#003366"/>';
  for (const enlarged of [undefined, 2000]) {
    const unsized = await svgPreview(drawing, ['100%', '100%'], 90, enlarged);
    const sized = await svgPreview(drawing, [360, 216], 90, enlarged);
    assert.ok(unsized.data.equals(sized.data), `beside ${enlarged}`);
  }
});

test('an SVG stroke that does not scale looks the same alone and beside a profile of the natural size', async () => {
  const line =
    '<path d="M0 0 800 600" stroke="#000" stroke-width="4" vector-effect="non-scaling-stroke"/>';
  const alone = await svgPreview(line, [800, 600], 80);
  const beside = await svgPreview(line, [800, 600], 80, 800);
  assert.ok(alone.data.equals(beside.data));
});

test('no steps, a JPEG: width, height, cover and fit sizes', async () => {
  const bytes = await image(1024, 683, 3).jpeg({ quality: 90 }).toBuffer();
  const files = await uploaded(
    bytes,
    {
      '320w': { mode: 'inside', width: 320 },
      '199h': { mode: 'inside', height: 199 },
      '200x200': { mode: 'cover', width: 200, height: 200 },
      fit: { mode: 'inside', ...{ width: 2000, height: 1200 } },
    },
    ALL,
  );
  const base = await decoded(bytes, { width: 1024, height: 683 });
  await assertSame(
    files,
    '320w',
    await resizedAsBefore(base, fill(320, 213)),
    ALL,
  );
  await assertSame(
    files,
    '199h',
    await resizedAsBefore(base, fill(298, 199)),
    ALL,
  );
  await assertSame(
    files,
    '200x200',
    await resizedAsBefore(base, cover(200, 200)),
    ALL,
  );
  await assertSame(files, 'fit', base, ALL);
});

test('no steps, one small size: the decoder shrinks to its box', async () => {
  const bytes = await image(1024, 683, 3).jpeg({ quality: 90 }).toBuffer();
  const files = await uploaded(
    bytes,
    { '620w': { mode: 'inside', width: 620 } },
    STILL,
  );
  await assertSame(
    files,
    '620w',
    await resizedAsBefore(
      await decoded(bytes, { width: 621, height: 414 }),
      fill(620, 414),
    ),
    STILL,
  );
});

test('no steps, a portrait JPEG: cover crops top and bottom, on a box that rounds', async () => {
  // Box 19×26 on 60×80, a shrink of more than 2: the fit decides 26 over 25, and the JPEG loader
  // shrinks on load.
  const bytes = await image(60, 80, 3).jpeg({ quality: 90 }).toBuffer();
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
  const bytes = await image(640, 480, 4).png().toBuffer();
  const files = await uploaded(
    bytes,
    {
      '320w': { mode: 'inside', width: 320 },
      '200x200': { mode: 'cover', width: 200, height: 200 },
      fit: { mode: 'inside', ...{ width: 2000, height: 1200 } },
    },
    ALL,
  );
  const base = await decoded(bytes, { width: 640, height: 480 });
  await assertSame(
    files,
    '320w',
    await resizedAsBefore(base, fill(320, 240)),
    ALL,
  );
  await assertSame(
    files,
    '200x200',
    await resizedAsBefore(base, cover(200, 200)),
    ALL,
  );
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
  const bytes = await image(150, 100, 3).jpeg({ quality: 90 }).toBuffer();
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

test('an SVG preview does not depend on an enlarged profile of its pipeline', async () => {
  const icon =
    '<rect x="10" y="10" width="80" height="80" fill="none" stroke="#000" stroke-width="2" vector-effect="non-scaling-stroke"/>';
  const box = 'width="100" height="100" viewBox="0 0 100 100"';
  await Promise.all(
    [
      `<svg xmlns="http://www.w3.org/2000/svg" ${box}>${icon}</svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" ${box} clip-path="url(#c)"><clipPath id="c"><rect width="50" height="50"/></clipPath>${icon}</svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" ${box} transform="translate(50 0)">${icon}</svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" ${box}><style>svg[width="100"] rect{fill:#f00}</style>${icon}</svg>`,
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="-50-50 100 100"><circle r="50"/></svg>',
      '<!DOCTYPE svg [<!ENTITY w "50">]><svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 &w; &w;"><circle r="50"/></svg>',
    ].map(async (svg) => {
      const alone = await svgPreviewOf(svg, 50);
      const beside = await svgPreviewOf(svg, 50, 1000);
      const batch = await svgPreviewOf(svg, 50, 1000, ['large', 'small']);
      assert.ok(beside.data.equals(alone.data), svg);
      assert.ok(batch.data.equals(alone.data), svg);
    }),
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
    { fit: { mode: 'inside', ...{ width: 2000, height: 1200 } } },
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
  // `{ width: 2400 }` keeps the decode at full size: a fit alone is decoded at the fit's own size,
  // and the resize never runs. maxSize.height decides: the width alone would allow 2000×1333.
  const bytes = await image(2400, 1600, 3).jpeg({ quality: 90 }).toBuffer();
  const files = await uploaded(
    bytes,
    {
      fit: { mode: 'inside', ...{ width: 2000, height: 1200 } },
      '2400w': { mode: 'inside', width: 2400 },
    },
    STILL,
  );
  const base = await decoded(bytes, { width: 2400, height: 1600 });
  await assertSame(
    files,
    'fit',
    await resizedAsBefore(base, fill(1800, 1200)),
    STILL,
  );
});

test('no steps, a small source: a width-only size and a one-side box enlarge', async () => {
  const bytes = await image(100, 60, 3).jpeg({ quality: 90 }).toBuffer();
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
  const wide = await image(1024, 683, 3).jpeg({ quality: 90 }).toBuffer();
  let files = await uploaded(
    wide,
    { '620w': { mode: 'inside', width: 620 } },
    STILL,
    identity,
  );
  let source = await decoded(wide, { width: 1024, height: 683 });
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

  const large = await image(1200, 800, 3).jpeg({ quality: 90 }).toBuffer();
  files = await uploaded(
    large,
    { '3x199': { mode: 'cover', width: 3, height: 199 } },
    ['webp'],
    identity,
  );
  source = await decoded(large, { width: 1200, height: 800 });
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
  const portrait = await image(60, 80, 3).jpeg({ quality: 90 }).toBuffer();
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
