import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { Raster } from './contracts/decoder.ts';
import type { EncodeRequest, EngineCallOptions } from './contracts/engine.ts';
import { SharpEngine } from './engines/sharp.ts';
import { PipelineRegistry } from './pipelines.ts';
import { Profiles } from './profiles.ts';
import { FakeEngine } from './testHelpers/fakeEngine.ts';
import { createdRows, profileWorld } from './testHelpers/profileWorld.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type { DeepPartial, ProfileCatalog, ResizeConfig } from './types.d.ts';

class AnimatedAvifEngine extends FakeEngine {
  readonly frameCounts: number[] = [];

  constructor() {
    super({ formats: ['avif', 'jpeg'], animatedFormats: ['avif'] });
  }

  override encode(
    raster: Raster,
    request: EncodeRequest,
    opts: EngineCallOptions,
  ) {
    if (request.format === 'avif') {
      this.frameCounts.push(raster.info.frames ?? 1);
    }
    return super.encode(raster, request, opts);
  }
}

async function animation() {
  const frames = 80;
  const width = 2;
  const height = 2;
  const stack = Buffer.alloc(width * height * 3 * frames);
  for (let frame = 0; frame < frames; frame++) {
    for (let pixel = 0; pixel < width * height; pixel++) {
      const offset = (frame * width * height + pixel) * 3;
      stack[offset] = (frame % 5) * 60;
      stack[offset + 1] = (Math.floor(frame / 5) % 4) * 80;
      stack[offset + 2] = Math.floor(frame / 20) * 80;
    }
  }
  return sharp(stack, {
    raw: { width, height: height * frames, channels: 3, pageHeight: height },
  })
    .gif({ delay: Array(frames).fill(100) })
    .toBuffer();
}

test('custom animated formats invalidate stored output for frame and pixel limits', async () => {
  const engine = new AnimatedAvifEngine();
  const profiles = {
    animation: {
      geometry: { mode: 'width', width: 2 },
      formats: ['avif'],
      stale: 'same-source-and-pipeline',
    },
    still: {
      geometry: { mode: 'width', width: 2 },
      formats: ['jpeg'],
    },
  } as const satisfies ProfileCatalog;
  const config: DeepPartial<ResizeConfig> = {
    animated: true,
    formats: ['avif', 'jpeg'],
    limits: { animationFrames: 10, sourcePixels: 10_000, inputPixels: 10_000 },
  };
  const world = await profileWorld({
    body: await animation(),
    profiles,
    engine,
    config,
  });
  const names = ['animation', 'still'] as const;
  const [first] = createdRows(
    await world.images.ensure('m', names, { mode: 'inline' }),
  );
  assert.ok(first);
  assert.deepEqual(engine.frameCounts, [10]);
  let previous = first;
  let current = config;
  for (const [limits, expectedFrames] of [
    [{ animationFrames: 64, sourcePixels: 10_000, inputPixels: 10_000 }, 64],
    [{ animationFrames: 64, sourcePixels: 128, inputPixels: 10_000 }, 32],
    [{ animationFrames: 64, sourcePixels: 10_000, inputPixels: 64 }, 16],
  ] as const) {
    current = { ...config, limits };
    const images = await world.build({ config: current });
    assert.deepEqual(
      images.read(world.doc, names).map((row) => row.status),
      ['missing', 'ready'],
    );
    const results = await images.ensure('m', names, { mode: 'inline' });
    assert.deepEqual(
      results.map((row) => row.status),
      ['created', 'alreadyReady'],
    );
    const [row] = createdRows(results);
    assert.ok(row);
    assert.equal(engine.frameCounts.at(-1), expectedFrames);
    assert.notEqual(row.encodeSig, previous.encodeSig);
    assert.notEqual(row.profileStamp, previous.profileStamp);
    previous = row;
  }
  // The opt-in stale policy still accepts quality changes alone for a custom animated format.
  const codecs = makeImageConfig().encode.formats;
  const quality = await world.build({
    config: {
      ...current,
      encode: {
        formats: { ...codecs, avif: { ...codecs.avif, quality: 65 } },
      },
    },
  });
  assert.deepEqual(
    quality.read(world.doc, names).map((row) => row.status),
    ['stale', 'ready'],
  );
});

test('the built-in engine retains the existing profile recipes', () => {
  const expected = [
    ['84e18d7b8ac5e2cc', '1557322850d4274d', '3daf05f721f34063'],
    ['84e18d7b8ac5e2cc', '04207a68a62f691f', '3daf05f721f34063'],
  ];
  for (const [index, animated] of [false, true].entries()) {
    const catalog = new Profiles(
      {
        thumb: {
          geometry: { mode: 'width', width: 200 },
          formats: ['jpeg', 'webp', 'avif'],
        },
      },
      makeImageConfig({ animated }),
      new PipelineRegistry(),
      new SharpEngine(),
    );
    assert.deepEqual(
      catalog.select(['thumb'])[0].variants.map((variant) => variant.recipe),
      expected[index],
    );
  }
});
