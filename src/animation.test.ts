import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { refKey } from './testHelpers/fakes.ts';
import { createdRows, profileWorld } from './testHelpers/profileWorld.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type {
  DeepPartial,
  Preview,
  ProfileCatalog,
  ResizeConfig,
} from './types.d.ts';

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

test('a change of the frame and pixel limits makes animated previews again, and no still one', async () => {
  const profiles = {
    animation: {
      mode: 'inside',
      width: 2,
      formats: ['webp'],
    },
    still: {
      mode: 'inside',
      width: 2,
      formats: ['jpeg'],
    },
  } as const satisfies ProfileCatalog;
  const config: DeepPartial<ResizeConfig> = {
    animated: true,
    limits: { animationFrames: 10, sourcePixels: 10_000, inputPixels: 10_000 },
  };
  const world = await profileWorld({
    body: await animation(),
    profiles,
    config,
  });
  const frames = async (row: Preview) =>
    (await sharp(world.files.get(refKey(row.storageRef))).metadata()).pages;
  const names = ['animation', 'still'] as const;
  const [first] = createdRows(
    (await world.images.ensure('m', names, { mode: 'inline' })).results,
  );
  assert.ok(first);
  assert.equal(await frames(first), 10);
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
    const results = (await images.ensure('m', names, { mode: 'inline' }))
      .results;
    assert.deepEqual(
      results.map((row) => row.status),
      ['created', 'alreadyReady'],
    );
    const [row] = createdRows(results);
    assert.ok(row);
    assert.equal(await frames(row), expectedFrames);
    assert.notEqual(row.encodeSig, previous.encodeSig);
    assert.notEqual(row.profileStamp, previous.profileStamp);
    previous = row;
  }
  const codecs = makeImageConfig().encode.formats;
  const quality = await world.build({
    config: {
      ...current,
      encode: {
        formats: { ...codecs, webp: { ...codecs.webp, quality: 65 } },
      },
    },
  });
  assert.deepEqual(
    quality.read(world.doc, names).map((row) => row.status),
    ['missing', 'ready'],
  );
});

test('an animation with the highest loop count and frame time of a GIF gets its preview', async () => {
  const body = await animation();
  // Both are 16 bits. libvips counts one play more than the file, and a time in milliseconds.
  body.writeUInt16LE(65_535, body.indexOf('NETSCAPE2.0') + 13);
  body.writeUInt16LE(65_535, body.indexOf(Buffer.from([0x21, 0xf9, 4])) + 4);
  const world = await profileWorld({
    body,
    profiles: { a: { mode: 'inside', width: 2 } },
    config: { animated: true },
  });
  const { results } = await world.images.ensure('m', 'a', { mode: 'inline' });
  const [preview] = createdRows(results);
  assert.ok(preview, JSON.stringify(results));
  const file = world.files.get(refKey(preview.storageRef));
  const { loop, delay } = await sharp(file).metadata();
  assert.equal(loop, 65_535);
  assert.deepEqual(delay?.slice(0, 2), [65_535, 100]);
});
