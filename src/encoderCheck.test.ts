// What startup checks of the profiles' formats: that Sharp writes them, with the settings given.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { SharpEngine } from './engines/sharp.ts';
import { ResizeConfigError } from './errors.ts';
import { refKey } from './testHelpers/fakes.ts';
import { createdRows, profileWorld } from './testHelpers/profileWorld.ts';

test('startup checks the formats of the profiles, and no other, with the resolved settings', async (t) => {
  const verify = t.mock.method(SharpEngine.prototype, 'verify');
  await profileWorld({
    profiles: {
      card: { mode: 'inside', width: 20, formats: ['jpeg', 'webp'] },
    },
  });
  await profileWorld({
    profiles: { card: { mode: 'inside', width: 20, formats: ['webp'] } },
    config: { encode: { formats: { webp: {}, avif: { quality: 2 } } } },
  });
  // An upload-only instance has none to check.
  await profileWorld({ profiles: {} });
  assert.deepEqual(
    verify.mock.calls.map((call) => call.arguments[0]),
    [['jpeg', 'webp'], ['webp'], []],
  );
  const [, { encode, limits }] = verify.mock.calls[0].arguments;
  assert.equal(encode.formats.webp.quality, 82);
  assert.equal(limits.processingTimeoutSeconds, 30);
});

test('a profile format that Sharp cannot write is refused at startup, by name', async () => {
  await assert.rejects(
    profileWorld({
      profiles: { card: { mode: 'inside', width: 20, formats: ['raw'] } },
      config: { encode: { formats: { raw: {} } } },
    }),
    {
      code: 'RESIZE_ENGINE_FORMAT_UNSUPPORTED',
      message: "resize profile 'card': Sharp does not write 'raw'",
    },
  );
});

test('a profile format must have an encoder entry', async () => {
  await assert.rejects(
    profileWorld({
      profiles: {
        card: { mode: 'inside', width: 20, formats: ['jpeg'] },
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
          card: { mode: 'inside', width: 20, formats: [format] },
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

test('a jpg typo suggests a safe default', async () => {
  await assert.rejects(
    profileWorld({
      profiles: {
        card: { mode: 'inside', width: 50, formats: ['jpg'] },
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
        card: { mode: 'inside', width: 20, formats: ['jpg'] },
      },
      config: {
        encode: {
          formats: { jpg: { quality: 90 } },
          flatten: { formats: flatten, background: '#ffffff' },
        },
      },
    });
    const [row] = createdRows(
      (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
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
