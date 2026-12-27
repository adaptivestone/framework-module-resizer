import assert from 'node:assert/strict';
import { test } from 'node:test';
import defaultResizeConfig from '../config/resize.ts';
import { makeImageConfig } from '../testHelpers/resizeConfig.ts';
import type { ResizeConfig } from '../types.d.ts';
import { mergeImageConfig } from './image.ts';

const merge = (partial: unknown) => mergeImageConfig(partial) as ResizeConfig;

test("a complete config comes back deep-equal, with the host's own objects", () => {
  const config = makeImageConfig();
  const merged = merge(config);
  assert.deepEqual(merged, config);
  // Nothing needed a default, so the host's object itself comes back.
  assert.strictEqual(merged, config);
  assert.strictEqual(merged.upload, config.upload);
  assert.strictEqual(merged.encode, config.encode);
  assert.strictEqual(merged.limits, config.limits);
});

test('a partial limits section gets the default sourceBytes', () => {
  assert.equal(
    merge({ limits: { sourcePixels: 1 } }).limits.sourceBytes,
    268435456,
  );
});

test('encode.formats is replaced as a whole', () => {
  const formats = { webp: {} };
  const merged = merge({ encode: { formats } });
  assert.deepEqual(merged.encode.formats, { webp: {} });
  assert.strictEqual(merged.encode.formats, formats);
  // The other encode keys take their defaults.
  assert.deepEqual(merged.encode.sharpen, defaultResizeConfig.encode.sharpen);
  assert.deepEqual(merged.encode.flatten, defaultResizeConfig.encode.flatten);
});

test('objects merge key by key; arrays replace; undefined takes the default', () => {
  const uploadOnly = merge({ upload: { formats: ['webp'] } });
  assert.deepEqual(uploadOnly.upload.formats, ['webp']);
  assert.deepEqual(uploadOnly.limits, defaultResizeConfig.limits);
  assert.deepEqual(uploadOnly, {
    ...defaultResizeConfig,
    upload: { ...defaultResizeConfig.upload, formats: ['webp'] },
  });

  const limits = merge({ limits: { sourcePixels: 1 } }).limits;
  assert.deepEqual(limits, { ...defaultResizeConfig.limits, sourcePixels: 1 });

  const upload = merge({ upload: { formats: ['png'] } }).upload;
  assert.equal(upload.maxBytes, defaultResizeConfig.upload.maxBytes);
  assert.deepEqual(upload.formats, ['png']);

  assert.equal(merge({ encode: { sharpen: false } }).encode.sharpen, false);

  assert.deepEqual(
    merge({ limits: undefined }).limits,
    defaultResizeConfig.limits,
  );
  assert.deepEqual(merge({}), defaultResizeConfig);
});

test('the result shares no object with the defaults', () => {
  const before = structuredClone(defaultResizeConfig);
  const merged = merge({ upload: { formats: ['webp'] } });
  merged.limits.sourcePixels = 1;
  merged.encode.formats.jpeg.quality = 1;
  merged.upload.formats.push('tiff');
  merge({ limits: { inputPixels: 2 } }).upload.maxBytes = 1;
  assert.deepEqual(defaultResizeConfig, before);
  assert.notStrictEqual(merge({}).encode, merge({}).encode);
});

test('a value that is not an object is returned as it is; unknown and removed keys pass through', () => {
  assert.equal(mergeImageConfig('x'), 'x');
  assert.equal(mergeImageConfig(null), null);
  const list = [1];
  assert.strictEqual(mergeImageConfig(list), list);
  const merged = mergeImageConfig({ webpAvifOnly: true }) as Record<
    string,
    unknown
  >;
  assert.equal(merged.webpAvifOnly, true);
  // A wrong type inside is kept for validation to report.
  assert.equal(merge({ limits: 'x' }).limits, 'x');
});
