import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generationOf } from './helpers/mediaRevision.ts';
import { createResizer } from './index.ts';
import { docMedia, memoryStorage, silentLogger } from './testHelpers/fakes.ts';
import type { MediaLike, Preview } from './types.d.ts';

function row(key: string, resizer = 'default', pipeline = 'default'): Preview {
  return {
    storageRef: { key },
    identity: `${resizer}:${pipeline}:${key}`,
    resizer,
    pipeline,
    sizeKey: '@thumb',
    format: 'jpeg',
    contentType: 'image/jpeg',
    sourceRevision: 'v1',
    generation: '0:0',
  };
}
async function fixture() {
  const doc: MediaLike = {
    id: 'm',
    original: { sourceRevision: 'v1', storageRef: { key: 'o' } },
    previews: [
      row('a'),
      row('watermark', 'default', 'wm'),
      row('other', 'other'),
    ],
  };
  const media = docMedia(new Map([['m', doc]]));
  const { storage, deleted } = memoryStorage({ withDelete: true });
  const images = await createResizer(
    {},
    {
      storage,
      media,
      logger: silentLogger,
      profiles: {},
    },
  );
  return { doc, media, images, deleted };
}

test('pipeline invalidation is one command and preserves other pipelines and resizers', async () => {
  const f = await fixture();
  f.media.loadMedia = async () => {
    throw Error('invalidation must not read before its atomic write');
  };
  assert.deepEqual(
    await f.images.invalidate({ mediaId: 'm', pipeline: 'wm' }),
    [{ key: 'watermark' }],
  );
  assert.equal(f.media.invalidateCalls.length, 1);
  assert.deepEqual(
    f.doc.previews?.map((p) => p.storageRef),
    [{ key: 'a' }, { key: 'other' }],
  );
  assert.equal(
    generationOf(f.doc, { resizer: 'default', pipeline: 'wm' }),
    '0:1',
  );
  assert.equal(
    generationOf(f.doc, { resizer: 'default', pipeline: 'default' }),
    '0:0',
  );
  assert.deepEqual(f.deleted, []);
});

test('all-pipeline invalidation increments the Resizer generation, including an empty scope', async () => {
  const f = await fixture();
  assert.deepEqual(await f.images.invalidate({ mediaId: 'm' }), [
    { key: 'a' },
    { key: 'watermark' },
  ]);
  assert.equal(
    generationOf(f.doc, { resizer: 'default', pipeline: 'wm' }),
    '1:0',
  );
  assert.deepEqual(await f.images.invalidate({ mediaId: 'm' }), []);
  assert.equal(
    generationOf(f.doc, { resizer: 'default', pipeline: 'wm' }),
    '2:0',
  );
  assert.equal(f.doc.previews?.length, 1);
});

test('invalidation of an unregistered pipeline still leaves a durable generation barrier', async () => {
  const f = await fixture();
  assert.deepEqual(
    await f.images.invalidate({ mediaId: 'm', pipeline: 'renamed' }),
    [],
  );
  assert.equal(
    generationOf(f.doc, { resizer: 'default', pipeline: 'renamed' }),
    '0:1',
  );
});

test('a deleted media returns no refs and a failed atomic invalidation rejects', async () => {
  const f = await fixture();
  assert.deepEqual(await f.images.invalidate({ mediaId: 'gone' }), []);
  const error = Error('database offline');
  f.media.invalidatePreviews = async () => {
    throw error;
  };
  await assert.rejects(
    f.images.invalidate({ mediaId: 'm' }),
    (caught) => caught === error,
  );
});
