import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { EngineVerification, ImageEngine } from './contracts/engine.ts';
import { createEngine } from './engineCheck.ts';
import { SharpEngine } from './engines/sharp.ts';
import { ResizeConfigError } from './errors.ts';
import { refKey } from './testHelpers/fakes.ts';
import { createdRows, profileWorld } from './testHelpers/profileWorld.ts';

const engineOf = (over: Partial<ImageEngine> = {}): ImageEngine => ({
  id: 'host',
  formats: ['jpeg', 'webp', 'avif'],
  animatedFormats: [],
  resize: async (r) => r,
  encode: async () => {
    throw Error('unused');
  },
  ...over,
});

test('engine shape is validated independently of class identity', () => {
  for (const value of [
    null,
    '',
    {},
    engineOf({ id: '' }),
    engineOf({ formats: [] }),
    engineOf({ animatedFormats: undefined as never }),
    engineOf({ resize: null as never }),
    engineOf({ encode: undefined as never }),
    engineOf({ verify: 1 as never }),
  ]) {
    assert.throws(() => createEngine(value), { code: 'RESIZE_ENGINE_INVALID' });
  }
  const own = engineOf();
  assert.equal(createEngine(own), own);
  assert.ok(createEngine() instanceof SharpEngine);
});

test('custom engine startup receives every selected profile encoder and validated limits', async () => {
  let received: EngineVerification | undefined;
  await profileWorld({
    profiles: {
      card: {
        geometry: { mode: 'inside', width: 20 },
        formats: ['jpeg', 'webp'],
      },
    },
    engine: engineOf({
      verify: (settings) => {
        received = settings;
      },
    }),
  });
  assert.deepEqual(received?.formats, ['jpeg', 'webp']);
  assert.equal(received?.encode.formats.webp.quality, 82);
  assert.equal(received?.limits.processingTimeoutSeconds, 30);
});

test('a host startup failure passes through and a missing codec is diagnosed before media', async () => {
  const boom = Error('no licence');
  await assert.rejects(
    profileWorld({
      engine: engineOf({
        verify: () => {
          throw boom;
        },
      }),
    }),
    boom,
  );
  await assert.rejects(
    profileWorld({ engine: engineOf({ formats: ['jpeg'] }) }),
    { code: 'RESIZE_ENGINE_FORMAT_UNSUPPORTED' },
  );
});

test('a profile format must have an encoder entry', async () => {
  await assert.rejects(
    profileWorld({
      profiles: {
        card: { geometry: { mode: 'inside', width: 20 }, formats: ['jpeg'] },
      },
      config: { encode: { formats: { webp: {} } } },
    }),
    { code: 'RESIZE_CONFIG_FORMATS_INVALID' },
  );
});

for (const [format, options] of [
  ['jpeg', { quality: 101 }],
  ['webp', { quality: 0 }],
  ['heic', {}],
] as const) {
  test(`Sharp refuses invalid ${format} options at startup`, async () => {
    await assert.rejects(
      profileWorld({
        profiles: {
          card: { geometry: { mode: 'inside', width: 20 }, formats: [format] },
        },
        config: { encode: { formats: { [format]: options } } },
      }),
      (err: ResizeConfigError) =>
        err instanceof ResizeConfigError &&
        !err.retryable &&
        err.message.includes(`encode.formats.${format}`),
    );
  });
}

test('only selected profile formats are passed to engine verification', async () => {
  const checks: string[][] = [];
  await profileWorld({
    profiles: {
      card: { geometry: { mode: 'inside', width: 20 }, formats: ['webp'] },
    },
    engine: engineOf({
      formats: ['webp'],
      verify: ({ formats }) => {
        checks.push([...formats]);
      },
    }),
    config: { encode: { formats: { webp: {}, avif: { quality: 2 } } } },
  });
  assert.deepEqual(checks, [['webp']]);
});

test('an upload-only instance probes no encoders and a jpg typo suggests a safe default', async () => {
  const checks: string[][] = [];
  await profileWorld({
    profiles: {},
    engine: engineOf({
      verify: ({ formats }) => {
        checks.push(formats);
      },
    }),
  });
  assert.deepEqual(checks, [[]]);
  await assert.rejects(
    profileWorld({
      profiles: {
        card: { geometry: { mode: 'inside', width: 50 }, formats: ['jpg'] },
      },
    }),
    /jpeg.*encode.flatten.formats/,
  );
});

test('JPEG aliases use their own encoder and flatten settings', async () => {
  const body = await sharp({
    create: {
      width: 40,
      height: 30,
      channels: 4,
      background: { r: 200, g: 30, b: 90, alpha: 0 },
    },
  })
    .png()
    .toBuffer();
  const pixel = async (flatten: string[]) => {
    const world = await profileWorld({
      body,
      profiles: {
        card: { geometry: { mode: 'inside', width: 20 }, formats: ['jpg'] },
      },
      config: {
        encode: {
          formats: { jpg: { quality: 90 } },
          flatten: { formats: flatten, background: '#ffffff' },
        },
      },
    });
    const [row] = createdRows(
      await world.images.ensure('m', ['card'], { mode: 'inline' }),
    );
    assert.equal(row.format, 'jpg');
    assert.equal(row.contentType, 'image/jpeg');
    const bytes = world.files.get(refKey(row.storageRef));
    assert.ok(bytes);
    return [...(await sharp(bytes).raw().toBuffer()).subarray(0, 3)];
  };
  assert.deepEqual(await pixel(['jpeg']), [0, 0, 0]);
  assert.deepEqual(await pixel(['jpg']), [255, 255, 255]);
});
