import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import sharp from 'sharp';
import { SharpDecoder } from './decoders/sharp.ts';
import { SharpEngine } from './engines/sharp.ts';
import { rasterToSharp, sharpToRaster } from './engines/sharpRaster.ts';
import { ResizeMediaError } from './errors.ts';
import { refKey } from './testHelpers/fakes.ts';
import { createdRows, profileWorld } from './testHelpers/profileWorld.ts';
import type { ProfileGeometry } from './types.d.ts';

const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>',
);

async function render(
  t: TestContext,
  geometry: ProfileGeometry,
  names: string[],
) {
  const decoded: number[][] = [];
  const resize = t.mock.method(SharpEngine.prototype, 'resize');
  const world = await profileWorld({
    body: svg,
    profiles: {
      A: { ...geometry, formats: ['webp'] },
      B: {
        mode: 'inside',
        width: 400,
        upscale: true,
        formats: ['webp'],
      },
    },
    pipelines: {
      default: {
        beforeSteps: [
          (raster, meta) => {
            decoded.push([raster.info.width, raster.info.height, meta.scale]);
            return sharpToRaster(
              rasterToSharp(raster).extract({
                left: 0,
                top: 0,
                width: raster.info.width / 2,
                height: raster.info.height,
              }),
            );
          },
        ],
      },
    },
  });
  const rows = createdRows(
    (await world.images.ensure('m', names, { mode: 'inline' })).results,
  );
  assert.equal(rows.length, names.length);
  for (const row of rows) {
    const bytes = world.files.get(refKey(row.storageRef));
    assert.ok(bytes);
    const meta = await sharp(bytes).metadata();
    assert.deepEqual(
      [meta.width, meta.height],
      [row.actualWidth, row.actualHeight],
    );
  }
  const row = rows.find((candidate) => candidate.sizeKey === '@A');
  assert.ok(row);
  const resized = resize.mock.calls.map(({ arguments: [{ info }, to] }) => [
    info.width,
    info.height,
    to.width,
    to.height,
  ]);
  resize.mock.restore();
  return { row, decoded, resized };
}

for (const [name, geometry, expected] of [
  ['width without enlargement', { mode: 'inside', width: 200 }, [50, 100]],
  [
    'width with enlargement',
    { mode: 'inside', width: 200, upscale: true },
    [200, 400],
  ],
  [
    'cover without enlargement',
    { mode: 'cover', width: 200, height: 200 },
    [50, 50],
  ],
] as const) {
  test(`SVG beforeSteps plan ${name} from natural dimensions regardless of sibling profiles`, async (t) => {
    const alone = await render(t, geometry, ['A']);
    const together = await render(t, geometry, ['A', 'B']);
    for (const { row } of [alone, together]) {
      assert.deepEqual([row.actualWidth, row.actualHeight], expected);
    }
    assert.equal(alone.row.encodeSig, together.row.encodeSig);
    assert.deepEqual(alone.decoded, together.decoded);
    assert.deepEqual(together.decoded, [[400, 400, 4]]);
    // The larger output uses the high-density crop, without first reducing it to 50×100.
    assert.ok(
      together.resized.some(
        ([width, height, outputWidth, outputHeight]) =>
          width === 200 &&
          height === 400 &&
          outputWidth === 400 &&
          outputHeight === 800,
      ),
    );
  });
}

test('an enlarged sibling over the pixel budget leaves the other profiles of an SVG ready', async (t) => {
  const render = t.mock.method(SharpDecoder.prototype, 'render');
  const { images } = await profileWorld({
    body: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="2000"/>',
    ),
    profiles: {
      thumb: { mode: 'inside', width: 10, formats: ['webp'] },
      hero: {
        mode: 'cover',
        width: 600,
        height: 600,
        upscale: true,
        formats: ['webp'],
      },
    },
    // The hero needs 600×6000 pixels of the drawing.
    config: { limits: { sourcePixels: 1_000_000 } },
  });
  assert.ok((await images.ensure('m', 'thumb')).ready);
  assert.ok((await images.ensure('m', 'hero')).ready);
  const [small, large] = render.mock.calls.map(({ arguments: [, box] }) => box);
  assert.deepEqual(small, { width: 10, height: 100 });
  // As sharp as the budget allows, in the proportions of the drawing.
  assert.ok(large && large.width >= 310);
  assert.ok(large.width * large.height <= 1_000_000);
  assert.ok(Math.abs(large.height / large.width - 10) < 0.05);
});

test('an enlarged drawing that fails leaves the smaller profiles of its batch ready', async (t) => {
  const { render } = SharpDecoder.prototype;
  t.mock.method(
    SharpDecoder.prototype,
    'render',
    async function (this: SharpDecoder, ...args: Parameters<typeof render>) {
      if (args[1].width > 100) {
        throw new ResizeMediaError('too heavy', {
          code: 'RESIZE_SVG_RENDER_TIMEOUT',
          retryable: false,
        });
      }
      return render.apply(this, args);
    },
  );
  const { images, doc } = await profileWorld({
    body: svg,
    profiles: {
      hero: { mode: 'inside', width: 400, upscale: true, formats: ['webp'] },
      thumb: { mode: 'inside', width: 10, formats: ['webp'] },
      own: { mode: 'inside', width: 100, formats: ['webp'] },
    },
  });
  const report = await images.ensure('m', ['hero', 'thumb', 'own']);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.issues.map(({ profile, reason }) => [profile, reason]),
    [['hero', 'RESIZE_SVG_RENDER_TIMEOUT']],
  );
  assert.deepEqual(doc.previews?.map((p) => p.sizeKey).sort(), [
    '@own',
    '@thumb',
  ]);
});

test('SVG beforeSteps produce the same pixels for a profile alone and in a batch', async () => {
  const scales: number[] = [];
  const world = await profileWorld({
    body: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="50" height="100"/></svg>',
    ),
    profiles: {
      small: { mode: 'inside', width: 100, formats: ['png'] },
      large: { mode: 'inside', width: 1000, upscale: true, formats: ['png'] },
      poster: {
        mode: 'inside',
        width: 2000,
        upscale: true,
        pipeline: 'other',
        formats: ['png'],
      },
    },
    config: { encode: { formats: { png: {} } } },
    pipelines: {
      default: {
        beforeSteps: [
          (raster, meta) => {
            scales.push(meta.scale);
            return sharpToRaster(rasterToSharp(raster).blur(5));
          },
        ],
      },
      other: {},
    },
  });
  async function pixels(names: string[]) {
    const rows = createdRows((await world.images.ensure('m', names)).results);
    assert.equal(rows.length, names.length);
    const small = rows.find((row) => row.sizeKey === '@small');
    assert.ok(small);
    const bytes = world.files.get(refKey(small.storageRef));
    assert.ok(bytes);
    return sharp(bytes).raw().toBuffer();
  }
  const alone = await pixels(['small']);
  await world.images.invalidate({ mediaId: 'm' });
  const together = await pixels(['large', 'small']);
  assert.deepEqual(scales, [10, 10]);
  assert.ok(alone.equals(together));
});
