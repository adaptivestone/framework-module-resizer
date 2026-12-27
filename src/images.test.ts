import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  getPreviewIdentity,
  hasOriginal,
  previewScope,
  requireMediaId,
  storedPreviewRows,
} from './images.ts';
import type { MediaLike, Preview } from './types.d.ts';

const DEFAULT_SCOPE = { resizer: 'default', pipeline: 'default' };

test('hasOriginal requires a stored locator and accepts valid falsy scalar locators', () => {
  for (const media of [
    undefined,
    null,
    {},
    { original: null },
    { original: {} },
    { original: { storageRef: null } },
  ]) {
    assert.equal(hasOriginal(media), false);
  }
  for (const storageRef of [{ bucket: 'b', key: 'k' }, {}, 0, '']) {
    assert.equal(hasOriginal({ original: { storageRef } }), true);
  }
});

test('media ids use the explicit id before a stringified database id', () => {
  assert.equal(
    requireMediaId({ id: 'explicit', _id: { toString: () => 'database' } }),
    'explicit',
  );
  assert.equal(
    requireMediaId({ _id: { toString: () => 'database' } }),
    'database',
  );
  for (const media of [{}, { id: '' }]) {
    assert.throws(() => requireMediaId(media), { code: 'RESIZE_MEDIA_NO_ID' });
  }
});

describe('profile identity', () => {
  test('uses exactly scope, @profile and format without a filter suffix', () => {
    assert.equal(
      getPreviewIdentity(DEFAULT_SCOPE, '@avatar', 'webp'),
      'default:default:@avatar:webp',
    );
    assert.equal(
      getPreviewIdentity(
        { resizer: 'listings', pipeline: 'watermark' },
        '@article',
        'avif',
      ),
      'listings:watermark:@article:avif',
    );
  });
  test('keeps profiles, formats and scopes separate', () => {
    const ids = [
      getPreviewIdentity(DEFAULT_SCOPE, '@avatar', 'webp'),
      getPreviewIdentity(DEFAULT_SCOPE, '@article', 'webp'),
      getPreviewIdentity(DEFAULT_SCOPE, '@avatar', 'jpeg'),
      getPreviewIdentity(
        { resizer: 'listings', pipeline: 'default' },
        '@avatar',
        'webp',
      ),
      getPreviewIdentity(
        { resizer: 'default', pipeline: 'watermark' },
        '@avatar',
        'webp',
      ),
    ];
    assert.equal(new Set(ids).size, ids.length);
  });
  test('scope delimiters are encoded and cannot shift identity fields', () => {
    const a = getPreviewIdentity(
      { resizer: 'a:b', pipeline: 'c' },
      '@avatar',
      'webp',
    );
    const b = getPreviewIdentity(
      { resizer: 'a', pipeline: 'b:c' },
      '@avatar',
      'webp',
    );
    assert.notEqual(a, b);
    assert.equal(a, 'a%3Ab:c:@avatar:webp');
    assert.notEqual(
      a,
      getPreviewIdentity(
        { resizer: 'a%3Ab', pipeline: 'c' },
        '@avatar',
        'webp',
      ),
    );
  });
});

test('previewScope supplies default scope names and preserves named scope', () => {
  assert.deepEqual(previewScope({}), DEFAULT_SCOPE);
  assert.deepEqual(previewScope({ pipeline: 'watermark' }), {
    resizer: 'default',
    pipeline: 'watermark',
  });
  assert.deepEqual(
    previewScope({ resizer: 'listings', pipeline: 'watermark' }),
    { resizer: 'listings', pipeline: 'watermark' },
  );
});

function row(fields: Partial<Preview> = {}): Preview {
  return {
    storageRef: { key: 'preview' },
    sizeKey: '@avatar',
    format: 'webp',
    contentType: 'image/webp',
    sourceRevision: 'v1',
    generation: '0:0',
    profileStamp: 'profile',
    actualWidth: 16,
    actualHeight: 12,
    ...fields,
  };
}

describe('stored profile rows', () => {
  test('keeps another resizer and pipeline outside the requested scope', () => {
    const media = {
      previews: [
        row(),
        row({ resizer: 'listings', storageRef: { key: 'listings' } }),
        row({
          resizer: 'listings',
          pipeline: 'watermark',
          storageRef: { key: 'watermark' },
        }),
      ],
    };
    assert.deepEqual(
      [
        ...storedPreviewRows(media, {
          resizer: 'listings',
          pipeline: 'default',
        }),
      ].map((p) => p.storageRef),
      [{ key: 'listings' }],
    );
    assert.deepEqual([...storedPreviewRows({}, DEFAULT_SCOPE)], []);
  });
  test('yields every usable version once in storage order', () => {
    const previews = [
      row({ storageRef: 'old' }),
      row({ sizeKey: '@article' }),
      row({ storageRef: 'new' }),
    ];
    assert.deepEqual(
      [...storedPreviewRows({ previews }, DEFAULT_SCOPE)],
      previews,
    );
  });
  test('skips malformed, unreferenced and SVG rows without losing valid siblings', () => {
    const good = row();
    const malformed = [
      null,
      undefined,
      row({ storageRef: null }),
      row({ contentType: undefined }),
      row({ contentType: 'image/svg+xml' }),
      row({ format: 'svg' }),
      row({ sizeKey: undefined }),
      row({ format: undefined }),
    ];
    const media = { previews: [...malformed, good] } as unknown as MediaLike;
    assert.deepEqual([...storedPreviewRows(media, DEFAULT_SCOPE)], [good]);
  });
  test('valid scalar locator values are retained', () => {
    for (const storageRef of [0, '', false]) {
      const value = row({ storageRef });
      assert.deepEqual(
        [...storedPreviewRows({ previews: [value] }, DEFAULT_SCOPE)],
        [value],
      );
    }
  });
});
