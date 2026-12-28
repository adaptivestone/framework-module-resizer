import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { Raster } from './contracts/decoder.ts';
import { createResizer } from './index.ts';
import { docMedia, memoryStorage, silentLogger } from './testHelpers/fakes.ts';
import type { MediaLike } from './types.d.ts';

async function fixture(step?: (raster: Raster) => Promise<Raster>) {
  const docs = new Map<string, MediaLike>();
  const media = docMedia(docs);
  const { storage } = memoryStorage();
  const deleted: unknown[] = [];
  const warnings: unknown[][] = [];
  storage.delete = async (ref) => {
    deleted.push(ref);
  };
  const build = (
    quality = 80,
    cleanupRetentionMs?: number,
    cleanup: true | 'default' = true,
  ) =>
    createResizer(
      {
        ...(cleanup === true ? { cleanup } : {}),
        cleanupRetentionMs,
        encode: { formats: { jpeg: { quality } } },
      },
      {
        storage,
        media,
        logger: {
          ...silentLogger,
          warn: (...args) => void warnings.push(args),
        },
        profiles: {
          thumb: {
            mode: 'inside',
            width: 10,
            upscale: false,
            formats: ['jpeg'],
          },
        },
        pipelines: { default: { steps: step ? [step] : [] } },
      },
    );
  const resizer = await build();
  const original = await resizer.uploadOriginal({
    visibility: 'private',
    body: await sharp({
      create: { width: 24, height: 18, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer(),
  });
  const doc: MediaLike = { id: 'm', original, previews: [] };
  docs.set('m', doc);
  return { docs, media, resizer, deleted, warnings, doc, build };
}

test('commands use ids and leave a frozen read snapshot untouched', async () => {
  const f = await fixture();
  const snapshot = Object.freeze(structuredClone(f.doc));
  assert.equal(f.resizer.read(snapshot, ['thumb'])[0].status, 'missing');
  const result = (await f.resizer.ensure('m', ['thumb'], { mode: 'inline' }))
    .results;
  assert.equal(result[0].status, 'created');
  assert.equal(f.doc.previews?.length, 1);
  assert.equal(snapshot.previews?.length, 0);
});

test('by default a replaced preview keeps its file, and nothing is scheduled for deletion', async () => {
  const f = await fixture();
  await (await f.build(80, 0, 'default')).ensure('m', ['thumb'], {
    mode: 'inline',
  });
  const old = f.doc.previews?.[0]?.storageRef;
  const next = await f.build(70, 0, 'default');
  const [result] = (await next.ensure('m', ['thumb'], { mode: 'inline' }))
    .results;
  assert.equal(result.status, 'created');
  assert.notDeepEqual(f.doc.previews?.[0]?.storageRef, old);
  assert.deepEqual(f.deleted, []);
  assert.deepEqual(f.doc.resizeCleanup ?? [], []);
});

test('invalidation while the first render is running publishes no old output', async () => {
  let invalidate: () => Promise<unknown>;
  const f = await fixture(async (raster) => {
    await invalidate();
    return raster;
  });
  invalidate = () => f.resizer.invalidate({ mediaId: 'm' });
  const result = (await f.resizer.ensure('m', ['thumb'], { mode: 'inline' }))
    .results;
  assert.equal(result[0].status, 'superseded');
  assert.equal(f.doc.previews?.length, 0);
  assert.equal(
    f.deleted.length,
    1,
    'unpublished upload is reclaimed immediately',
  );
});

test('ordinary replacement retains old URLs until persistent cleanup is drained', async () => {
  const f = await fixture();
  await f.resizer.ensure('m', ['thumb'], { mode: 'inline' });
  const old = f.doc.previews?.[0]?.storageRef;
  const next = await f.build(70);
  await next.ensure('m', ['thumb'], { mode: 'inline' });
  assert.deepEqual(f.deleted, []);
  assert.equal(f.doc.resizeCleanup?.length, 1);
  assert.equal((await next.drainCleanup({ mediaId: 'm' })).deleted.length, 0);
  await next.drainCleanup({
    mediaId: 'm',
    now: new Date(Date.now() + 86_400_001),
  });
  assert.deepEqual(f.deleted, [old]);
});

for (const stage of [
  'pendingCleanup',
  'loadMedia',
  'acknowledgeCleanup',
] as const) {
  test(`a failed immediate cleanup ${stage} preserves the committed result and replacement observer`, async () => {
    const f = await fixture();
    await f.resizer.ensure('m', ['thumb'], { mode: 'inline' });
    const old = f.doc.previews?.[0];
    assert.ok(old);
    const next = await f.build(70, 0);
    const replaced: unknown[] = [];
    next.hook('onPreviewReplaced', (row) => void replaced.push(row));
    const error = new Error(`cleanup ${stage} failed`);
    const original = {
      pendingCleanup: f.media.pendingCleanup,
      loadMedia: f.media.loadMedia,
      acknowledgeCleanup: f.media.acknowledgeCleanup,
    };
    let draining = false;
    f.media.pendingCleanup = async (...args) => {
      draining = true;
      if (stage === 'pendingCleanup') {
        throw error;
      }
      return original.pendingCleanup(...args);
    };
    f.media.loadMedia = async (...args) => {
      if (stage === 'loadMedia' && draining) {
        throw error;
      }
      return original.loadMedia(...args);
    };
    f.media.acknowledgeCleanup = async (...args) => {
      if (stage === 'acknowledgeCleanup') {
        throw error;
      }
      return original.acknowledgeCleanup(...args);
    };

    const result = (await next.ensure('m', ['thumb'], { mode: 'inline' }))
      .results;
    assert.equal(result[0].status, 'created');
    assert.equal(next.read(f.doc, ['thumb'])[0].status, 'ready');
    assert.notDeepEqual(f.doc.previews?.[0]?.storageRef, old.storageRef);
    assert.deepEqual(replaced, [old]);
    assert.equal(f.doc.resizeCleanup?.length, 1);
    assert.deepEqual(
      f.deleted,
      stage === 'acknowledgeCleanup' ? [old.storageRef] : [],
    );
    assert.ok(
      f.warnings.some(
        ([line, cause]) =>
          String(line).includes('pending cleanup will be retried') &&
          cause === error,
      ),
    );
    Object.assign(f.media, original);
    await next.drainCleanup({ mediaId: 'm' });
    assert.equal(f.doc.resizeCleanup?.length, 0);
  });
}

test('immediate revocation also deletes previous retained versions of the pipeline', async () => {
  const f = await fixture();
  await f.resizer.ensure('m', ['thumb'], { mode: 'inline' });
  const old = f.doc.previews?.[0]?.storageRef;
  const next = await f.build(70);
  await next.ensure('m', ['thumb'], { mode: 'inline' });
  const current = f.doc.previews?.[0]?.storageRef;
  const result = await next.revoke({ mediaId: 'm', pipeline: 'default' });
  assert.deepEqual(result.deleted, [old, current]);
  assert.equal(f.doc.previews?.length, 0);
  assert.equal(f.doc.resizeCleanup?.length, 0);
});

test('revocation checks persistent cleanup support before invalidating any rows', async () => {
  const { resizer, media, doc } = await fixture();
  await resizer.ensure('m', ['thumb'], { mode: 'inline' });
  const before = structuredClone(doc);
  Reflect.deleteProperty(media, 'acknowledgeCleanup');
  await assert.rejects(resizer.revoke({ mediaId: 'm' }), {
    code: 'RESIZE_MEDIA_COMMIT_MISSING',
  });
  assert.deepEqual(doc, before);
  assert.equal(media.invalidateCalls.length, 0);
});
