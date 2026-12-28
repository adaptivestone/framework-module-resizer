// Freshness and late-write races through named profiles and atomic source/generation fencing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { refKey } from './testHelpers/fakes.ts';
import {
  createdRows,
  profileWorld,
  statuses,
} from './testHelpers/profileWorld.ts';
import type { ProfileCatalog } from './types.d.ts';

const red = await sharp({
  create: { width: 64, height: 48, channels: 3, background: 'red' },
})
  .png()
  .toBuffer();
const blue = await sharp({
  create: { width: 64, height: 48, channels: 3, background: 'blue' },
})
  .png()
  .toBuffer();
const profiles = {
  card: {
    mode: 'cover',
    width: 20,
    height: 20,
    formats: ['webp'],
    stale: 'same-source-and-pipeline',
  },
} as const satisfies ProfileCatalog;
const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('only a compatible quality change may serve a stale named profile', async () => {
  const world = await profileWorld({
    body: red,
    profiles,
    config: { encode: { formats: { webp: { quality: 80 } } } },
  });
  await world.images.ensure('m', ['card'], { mode: 'inline' });
  const quality = await world.build({
    config: { encode: { formats: { webp: { quality: 60 } } } },
  });
  assert.equal(quality.read(world.doc, ['card'])[0].status, 'stale');
  const changedPipeline = await world.build({
    pipelines: { default: { version: '2' } },
  });
  assert.equal(changedPipeline.read(world.doc, ['card'])[0].status, 'missing');
  assert.deepEqual(
    statuses((await quality.ensure('m', ['card'], { mode: 'inline' })).results),
    ['created'],
  );
  assert.equal(quality.read(world.doc, ['card'])[0].status, 'ready');
  assert.equal(world.doc.previews?.length, 1);
});

test('replaced URLs remain usable until deferred cleanup reaches their retention deadline', async () => {
  const world = await profileWorld({
    body: red,
    profiles,
    config: {
      cleanup: true,
      cleanupRetentionMs: 1000,
      encode: { formats: { webp: { quality: 80 } } },
    },
  });
  const [old] = createdRows(
    (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
  );
  const quality = await world.build({
    config: {
      cleanup: true,
      cleanupRetentionMs: 1000,
      encode: { formats: { webp: { quality: 60 } } },
    },
  });
  const [fresh] = createdRows(
    (await quality.ensure('m', ['card'], { mode: 'inline' })).results,
  );
  assert.notEqual(refKey(old.storageRef), refKey(fresh.storageRef));
  assert.ok(world.files.has(refKey(old.storageRef)));
  await quality.drainCleanup({
    mediaId: 'm',
    now: new Date(Date.now() + 2000),
  });
  assert.equal(world.files.has(refKey(old.storageRef)), false);
  assert.ok(world.files.has(refKey(fresh.storageRef)));
  assert.ok(world.files.has(refKey(world.doc.original?.storageRef)));
});

test('invalidation fences a paused render even when there were no previews to remove', async () => {
  const entered = deferred(),
    release = deferred();
  const world = await profileWorld({
    body: red,
    profiles,
    config: { cleanup: true },
    pipelines: {
      default: {
        steps: [
          async (r) => {
            entered.resolve();
            await release.promise;
            return r;
          },
        ],
      },
    },
  });
  const rendering = world.images.ensure('m', ['card'], { mode: 'inline' });
  await entered.promise;
  assert.deepEqual(
    await world.images.invalidate({ mediaId: 'm', pipeline: 'default' }),
    [],
  );
  release.resolve();
  assert.deepEqual(statuses((await rendering).results), ['superseded']);
  assert.deepEqual(world.doc.previews, []);
  assert.equal(world.images.read(world.doc, ['card'])[0].status, 'missing');
  assert.equal(
    world.deleted.length,
    1,
    'the discarded upload is unreferenced and deleted',
  );
  assert.deepEqual(
    statuses(
      (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
    ),
    ['created'],
  );
});

test('a source replacement cannot publish the old pixels after its paused render resumes', async () => {
  const entered = deferred(),
    release = deferred();
  const world = await profileWorld({
    body: red,
    profiles,
    pipelines: {
      default: {
        steps: [
          async (r) => {
            entered.resolve();
            await release.promise;
            return r;
          },
        ],
      },
    },
  });
  const rendering = world.images.ensure('m', ['card'], { mode: 'inline' });
  await entered.promise;
  world.doc.original = await world.images.uploadOriginal({
    body: blue,
    visibility: 'private',
  });
  release.resolve();
  assert.deepEqual(statuses((await rendering).results), ['superseded']);
  assert.deepEqual(world.doc.previews, []);
  const [row] = createdRows(
    (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
  );
  const bytes = world.files.get(refKey(row.storageRef));
  assert.ok(bytes);
  const pixel = await sharp(bytes).resize(1, 1).raw().toBuffer();
  assert.ok(pixel[2] > 200 && pixel[0] < 20);
});

test('deleted media cannot be resurrected by a late inline commit', async () => {
  const entered = deferred(),
    release = deferred();
  const world = await profileWorld({
    body: red,
    profiles,
    pipelines: {
      default: {
        steps: [
          async (r) => {
            entered.resolve();
            await release.promise;
            return r;
          },
        ],
      },
    },
  });
  const rendering = world.images.ensure('m', ['card'], { mode: 'inline' });
  await entered.promise;
  world.docs.delete('m');
  release.resolve();
  assert.deepEqual(statuses((await rendering).results), ['superseded']);
  assert.equal(world.docs.has('m'), false);
});

test('an unknown commit outcome is reported as failure without deleting possibly committed files', async () => {
  const world = await profileWorld({
    body: red,
    profiles,
    wrapMedia: (store) => ({
      ...store,
      commit: async (request) => {
        await store.commit(request);
        throw Error('connection lost after commit');
      },
    }),
  });
  const result = (await world.images.ensure('m', ['card'], { mode: 'inline' }))
    .results;
  assert.deepEqual(statuses(result), ['failed']);
  assert.equal(world.doc.previews?.length, 1);
  assert.equal(world.deleted.length, 0);
  assert.deepEqual(
    statuses(
      (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
    ),
    ['alreadyReady'],
  );
});

test('observers cannot turn a successful commit into an operation failure', async () => {
  const world = await profileWorld({ body: red, profiles });
  world.images.hook('onPreviewGenerated', () => {
    throw Error('observer failed');
  });
  assert.deepEqual(
    statuses(
      (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
    ),
    ['created'],
  );
  assert.equal(world.doc.previews?.length, 1);
});
