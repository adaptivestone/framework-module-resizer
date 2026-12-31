import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { resetAppInstance } from '@adaptivestone/framework/helpers/appInstance.js';
import { buildLazyResizer } from '../factory/createResizer.ts';
import { resolveFrameworkConfig } from '../framework/config.ts';
import { FrameworkResizer } from '../framework/resizer.ts';
import { resolveImageConfig } from '../resizeConfig.ts';
import { Resizer, resetResizerForTests } from '../resizer.ts';
import {
  fakeMedia,
  memoryStorage,
  silentLogger,
} from '../testHelpers/fakes.ts';
import defaultResizeConfig from './resize.ts';

afterEach(() => {
  resetAppInstance();
  resetResizerForTests();
});

test('nested image overrides become a detached immutable snapshot and formats replace whole', () => {
  const input = {
    upload: { formats: ['jpeg'] },
    encode: { formats: { webp: { quality: 70 } }, sharpen: false as const },
    limits: { sourcePixels: 1234, sourceBytes: undefined },
  };
  const snapshot = resolveImageConfig(input);
  assert.deepEqual(snapshot.upload.formats, ['jpeg']);
  assert.deepEqual(snapshot.encode.formats, { webp: { quality: 70 } });
  assert.equal(snapshot.encode.sharpen, false);
  assert.deepEqual(snapshot.limits, {
    ...defaultResizeConfig.limits,
    sourcePixels: 1234,
  });
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.upload.formats));
  assert.ok(Object.isFrozen(snapshot.encode.formats.webp));
  assert.equal(Object.isFrozen(input.encode.formats.webp), false);
  input.encode.formats.webp.quality = 1;
  input.upload.formats.push('png');
  assert.equal(snapshot.encode.formats.webp.quality, 70);
  assert.deepEqual(snapshot.upload.formats, ['jpeg']);
  assert.strictEqual(resolveImageConfig(snapshot), snapshot);
  assert.notStrictEqual(
    resolveImageConfig({}).limits,
    defaultResizeConfig.limits,
  );
});

test('direct and factory construction apply the same nested image defaults', () => {
  const config = { encode: { formats: { webp: { quality: 70 } } } };
  const options = {
    storage: memoryStorage().storage,
    media: fakeMedia(),
    logger: silentLogger,
  };
  const direct = new Resizer({ ...options, config });
  const factory = buildLazyResizer(config, options);
  assert.deepEqual(direct.config, factory.config);
  assert.deepEqual(direct.config.encode.formats, { webp: { quality: 70 } });
  config.encode.formats.webp.quality = 1;
  assert.equal(direct.config.encode.formats.webp.quality, 70);
  assert.equal(factory.config.encode.formats.webp.quality, 70);
});

test('non-plain encoder data cannot leave mutable values inside a snapshot', () => {
  const options = { palette: new Map([['foreground', '#ffffff']]) };
  assert.throws(
    () => resolveImageConfig({ encode: { formats: { custom: options } } }),
    {
      code: 'RESIZE_CONFIG_INVALID',
      message: 'resize: profile settings must be plain data',
    },
  );
  assert.equal(Object.isFrozen(options), false);
  options.palette.set('foreground', '#000000');
  assert.equal(options.palette.get('foreground'), '#000000');
});

test('framework explicit partial settings reuse the resolved image snapshot', () => {
  const config = {
    mediaModelName: 'File',
    upload: { maxBytes: 1234 },
    encode: { sharpen: { cover: false } },
  };
  const resolved = resolveFrameworkConfig(config, {
    explicit: true,
    configName: 'resize',
  });
  const images = new FrameworkResizer({
    config,
    storage: memoryStorage().storage,
    media: fakeMedia(),
    tasks: false,
    logger: silentLogger,
  });
  assert.strictEqual(images.config, resolved.image);
  assert.equal(images.config.upload.maxBytes, 1234);
  assert.deepEqual(images.config.encode.sharpen, {
    cover: false,
    inside: false,
  });
  config.upload.maxBytes = 1;
  assert.equal(images.config.upload.maxBytes, 1234);
});

test('invalid partial settings keep their named errors and a lazy source can recover', async () => {
  for (const [config, code] of [
    [{ upload: { maxBytes: 0 } }, 'RESIZE_CONFIG_UPLOAD_MAX_BYTES_INVALID'],
    [{ upload: null }, 'RESIZE_CONFIG_UPLOAD_INVALID'],
    [{ maxSize: 100 }, 'RESIZE_CONFIG_INVALID'],
    [{ encode: { sharpen: { fit: true } } }, 'RESIZE_CONFIG_INVALID'],
    [{ engine: {} }, 'RESIZE_CONFIG_INVALID'],
  ] as const) {
    assert.throws(() => resolveImageConfig(config), { code });
  }
  assert.throws(
    () => resolveImageConfig({ maxSize: 100 }),
    /`maxSize` is not a setting — use upload, animated/,
  );
  assert.throws(
    () =>
      new Resizer({
        storage: memoryStorage().storage,
        media: fakeMedia(),
        config: null as never,
      }),
    { code: 'RESIZE_CONFIG_INVALID' },
  );
  let reads = 0;
  const images = new Resizer({
    storage: memoryStorage().storage,
    media: fakeMedia(),
    logger: silentLogger,
    config: () => ({ upload: { maxBytes: ++reads === 1 ? 0 : 1234 } }),
  });
  await assert.rejects(images.ready(), {
    code: 'RESIZE_CONFIG_UPLOAD_MAX_BYTES_INVALID',
  });
  await images.ready();
  assert.equal(images.config.upload.maxBytes, 1234);
  assert.equal(reads, 2);
});

test('framework rejects custom database configuration before registering a resizer', () => {
  const config = { mediaModelName: 'File' };
  assert.throws(
    () =>
      new FrameworkResizer({
        config,
        drivers: { database: {} } as never,
      }),
    { code: 'RESIZE_DRIVER_INVALID' },
  );
  assert.throws(
    () =>
      resolveFrameworkConfig(
        { ...config, drivers: { database: {} } },
        {
          explicit: true,
          configName: 'resize',
        },
      ),
    { code: 'RESIZE_CONFIG_INVALID' },
  );
  assert.throws(
    () =>
      resolveFrameworkConfig(
        { ...config, database: {} },
        {
          explicit: true,
          configName: 'resize',
        },
      ),
    { code: 'RESIZE_CONFIG_INVALID' },
  );
  assert.doesNotThrow(() => new FrameworkResizer({ config }));
});
