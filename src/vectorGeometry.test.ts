import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { SharpEngine } from './engines/sharp.ts';
import { rasterToSharp, sharpToRaster } from './engines/sharpRaster.ts';
import { refKey } from './testHelpers/fakes.ts';
import { createdRows, profileWorld } from './testHelpers/profileWorld.ts';
import type { ProfileGeometry } from './types.d.ts';

const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>',
);

async function render(geometry: ProfileGeometry, names: string[]) {
  const decoded: number[][] = [];
  const resized: number[][] = [];
  const engine = new SharpEngine();
  const resize = engine.resize.bind(engine);
  engine.resize = (raster, request, opts) => {
    resized.push([
      raster.info.width,
      raster.info.height,
      request.width,
      request.height,
    ]);
    return resize(raster, request, opts);
  };
  const world = await profileWorld({
    body: svg,
    engine,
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
  test(`SVG beforeSteps plan ${name} from natural dimensions regardless of sibling profiles`, async () => {
    const alone = await render(geometry, ['A']);
    const together = await render(geometry, ['A', 'B']);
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
