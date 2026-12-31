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

test('a media id that is not a non-empty string never reaches the store: a database could read an object as a query', async () => {
  const f = await fixture();
  const reached: unknown[] = [];
  for (const method of [
    'invalidatePreviews',
    'pendingCleanup',
    'loadMedia',
  ] as const) {
    f.media[method] = async (...args: unknown[]) => {
      reached.push(args);
      throw Error('reached the store');
    };
  }
  for (const mediaId of [undefined, null, '', 5, { $ne: null }]) {
    for (const call of ['invalidate', 'revoke', 'drainCleanup'] as const) {
      await assert.rejects(
        f.images[call]({ mediaId: mediaId as string }),
        {
          code: 'RESIZE_SETUP',
          retryable: false,
          message: `resize ${call}: mediaId must be a non-empty string`,
        },
        `${call} ${JSON.stringify(mediaId)}`,
      );
    }
  }
  assert.deepEqual(reached, []);
});

test('a storage without delete() and a limit that is no positive integer are final errors, before any write', async () => {
  const f = await fixture();
  for (const limit of [0, -1, 1.5]) {
    await assert.rejects(f.images.drainCleanup({ mediaId: 'm', limit }), {
      code: 'RESIZE_SETUP',
      retryable: false,
      message: 'resize drainCleanup: limit must be an integer of 1 or more',
    });
  }
  f.images.storage.delete = undefined;
  for (const call of ['drainCleanup', 'revoke'] as const) {
    await assert.rejects(f.images[call]({ mediaId: 'm' }), {
      code: 'RESIZE_STORAGE_DELETE_MISSING',
      retryable: false,
    });
  }
  assert.equal(f.media.invalidateCalls.length, 0);
});
