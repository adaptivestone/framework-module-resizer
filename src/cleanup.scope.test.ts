import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createResizer } from './index.ts';
import { docMedia, memoryStorage, silentLogger } from './testHelpers/fakes.ts';
import type { MediaLike, Preview } from './types.d.ts';

test('revoking one pipeline leaves other pipelines’ due files for ordinary cleanup', async () => {
  const row = (pipeline: string, key: string): Preview => ({
    identity: `default:${pipeline}:@thumb:jpeg`,
    resizer: 'default',
    pipeline,
    storageRef: { key },
    sizeKey: '@thumb',
    format: 'jpeg',
    contentType: 'image/jpeg',
  });
  const doc: MediaLike = {
    id: 'm',
    original: { storageRef: { key: 'original' }, sourceRevision: 'v1' },
    previews: [row('default', 'current'), row('other', 'other-current')],
    resizeCleanup: [
      {
        id: 'a',
        resizer: 'default',
        pipeline: 'other',
        ref: { key: 'other-retired' },
        notBefore: new Date(0),
      },
      {
        id: 'b',
        resizer: 'default',
        pipeline: 'default',
        ref: { key: 'retired' },
        notBefore: new Date(Date.now() + 60_000),
      },
    ],
  };
  const media = docMedia(new Map([['m', doc]]));
  const { storage, deleted } = memoryStorage({ withDelete: true });
  const resizer = await createResizer(
    {},
    {
      media,
      storage,
      logger: silentLogger,
      profiles: { thumb: { mode: 'inside', width: 10 } },
      pipelines: { default: {}, other: {} },
    },
  );

  const result = await resizer.revoke({ mediaId: 'm', pipeline: 'default' });
  assert.deepEqual(result.deleted, [{ key: 'retired' }, { key: 'current' }]);
  assert.deepEqual(deleted, ['retired', 'current']);
  assert.deepEqual(
    doc.previews?.map((entry) => entry.pipeline),
    ['other'],
  );
  assert.deepEqual(
    doc.resizeCleanup?.map((entry) => entry.id),
    ['a'],
  );

  await resizer.drainCleanup({ mediaId: 'm' });
  assert.deepEqual(deleted, ['retired', 'current', 'other-retired']);
});
