import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatPictureUrls } from './formatPictureUrls.ts';
import type { ProfileRead } from './types.d.ts';

const card = {
  status: 'ready',
  profile: 'card',
  format: 'webp',
  url: '/new',
  contentType: 'image/webp',
  width: 320,
  height: 240,
} as const;
test('group only visible URLs under the profile and format, preserving measured dimensions', () => {
  const view: ProfileRead[] = [
    card,
    {
      ...card,
      status: 'stale',
      format: 'jpeg',
      url: '/old',
      contentType: 'image/jpeg',
    },
    { profile: 'gallery', format: 'jpeg', status: 'missing' },
    {
      profile: 'gallery',
      format: 'avif',
      status: 'unavailable',
      reason: 'url',
    },
  ];
  assert.deepEqual(
    formatPictureUrls(Object.freeze(view), { id: 'id', mediaType: 'photo' }),
    {
      id: 'id',
      mediaType: 'photo',
      sizes: {
        card: {
          webp: {
            url: '/new',
            contentType: 'image/webp',
            width: 320,
            height: 240,
          },
          jpeg: {
            url: '/old',
            contentType: 'image/jpeg',
            width: 320,
            height: 240,
          },
        },
      },
    },
  );
  assert.deepEqual(formatPictureUrls([]), { sizes: {} });
});
test('ignore invalid dimension pairs even on a hand-built entry', () => {
  for (const height of [undefined, 0, -1, NaN, Infinity]) {
    assert.deepEqual(
      formatPictureUrls([{ ...card, height }]).sizes.card?.webp,
      {
        url: '/new',
        contentType: 'image/webp',
      },
    );
  }
});
test('profile and format names cannot address inherited properties', () => {
  for (const name of ['__proto__', 'constructor', 'toString']) {
    const result = formatPictureUrls([
      { ...card, profile: name, format: name },
    ]);
    assert.ok(Object.hasOwn(result.sizes, name));
    const byFormat = result.sizes[name];
    assert.ok(byFormat);
    assert.ok(Object.hasOwn(byFormat, name));
    assert.equal(byFormat[name]?.url, card.url);
    assert.equal(Object.getPrototypeOf(result.sizes), Object.prototype);
  }
});

test('missing profile and format lookups are absent', () => {
  const result = formatPictureUrls([card]);
  assert.equal(result.sizes.missing, undefined);
  assert.equal(result.sizes.card?.jpeg, undefined);
});
