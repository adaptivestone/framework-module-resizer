import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { drainDeferredCleanup } from '../../cleanup.ts';
import { generationOf, writeExpectation } from '../../helpers/mediaRevision.ts';
import { createResizer } from '../../index.ts';
import { memoryStorage, silentLogger } from '../../testHelpers/fakes.ts';
import type { MediaLike, Preview } from '../../types.d.ts';
import { MongoMediaStore } from './media.ts';
import { resizeMediaSchemaFragment } from './mediaFragment.ts';

let server: MongoMemoryServer;
let connection: mongoose.Connection;
const scope = { resizer: 'r.$', pipeline: 'p.$' };
const row = (key: string): Preview => ({
  identity: 'identity',
  resizer: scope.resizer,
  pipeline: scope.pipeline,
  sourceRevision: 'source-a',
  generation: '0:0',
  origin: 'origin',
  encodeSig: 'recipe',
  storageRef: { key },
  sizeKey: '@thumb',
  format: 'jpeg',
  contentType: 'image/jpeg',
});
before(async () => {
  server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose.createConnection(server.getUri()).asPromise();
});
after(async () => {
  await connection?.close();
  await server?.stop();
});
const model = () =>
  connection.models.RevisionMedia ??
  connection.model(
    'RevisionMedia',
    new mongoose.Schema({ ...resizeMediaSchemaFragment }, { minimize: false }),
  );
async function world(previews: Preview[] = []) {
  const doc = await model().create({
    original: { sourceRevision: 'source-a', storageRef: { key: 'original' } },
    previews,
  });
  const store = new MongoMediaStore({ model: model() });
  const id = String(doc._id);
  const snapshot = (await store.loadMedia(id)) as MediaLike;
  return { id, store, snapshot };
}

test('empty invalidation rejects the first in-flight render and dimensions in one atomic commit', async () => {
  const { id, store, snapshot } = await world();
  store.verify();
  const expected = writeExpectation(snapshot, scope);
  const invalidated = await store.invalidatePreviews({ mediaId: id, ...scope });
  assert.deepEqual(invalidated.removed, []);
  assert.equal(
    generationOf({ resizeGenerations: invalidated.generations }, scope),
    '0:1',
  );
  const result = await store.commit({
    mediaId: id,
    expected,
    rows: [row('late')],
    backfillDims: { width: 400, height: 300 },
  });
  assert.equal(result.status, 'superseded');
  const fresh = await store.loadMedia(id);
  assert.equal(fresh?.previews?.length, 0);
  assert.equal(fresh?.original?.width, undefined);
});

test('a dimensionless replacement original never receives the old source dimensions', async () => {
  const { id, store, snapshot } = await world();
  await model().updateOne(
    { _id: id },
    {
      $set: {
        original: {
          sourceRevision: 'source-b',
          storageRef: { key: 'original' },
        },
      },
    },
  );
  const result = await store.commit({
    mediaId: id,
    expected: writeExpectation(snapshot, scope),
    rows: [row('late')],
    backfillDims: { width: 400, height: 300 },
  });
  assert.equal(result.status, 'superseded');
  assert.equal((await store.loadMedia(id))?.original?.width, undefined);
});

test('all-pipeline invalidation fences new pipeline work and preserves another resizer', async () => {
  const other = { ...row('other'), identity: 'other', resizer: 'other' };
  const { id, store, snapshot } = await world([other]);
  await store.invalidatePreviews({ mediaId: id, resizer: scope.resizer });
  assert.equal(
    (
      await store.commit({
        mediaId: id,
        expected: writeExpectation(snapshot, scope),
        rows: [row('late')],
      })
    ).status,
    'superseded',
  );
  assert.equal((await store.loadMedia(id))?.previews?.[0]?.identity, 'other');
});

test('batch commit is atomic and returns gone separately from superseded', async () => {
  const { id, store, snapshot } = await world([row('old')]);
  await model().updateOne(
    { _id: id },
    { $set: { 'previews.0.encodeSig': 'new-recipe' } },
  );
  const next = { ...row('second'), identity: 'second', sizeKey: '@article' };
  assert.equal(
    (
      await store.commit({
        mediaId: id,
        expected: writeExpectation(snapshot, scope),
        rows: [row('new'), next],
      })
    ).status,
    'superseded',
  );
  assert.equal((await store.loadMedia(id))?.previews?.length, 1);
  await model().deleteOne({ _id: id });
  assert.equal(
    (
      await store.commit({
        mediaId: id,
        expected: writeExpectation(snapshot, scope),
        rows: [next],
      })
    ).status,
    'gone',
  );
});

test('replacement persists old URL deletion, respects retention and retries after a failed delete', async () => {
  const { id, store, snapshot } = await world([row('old')]);
  const due = new Date(Date.now() + 60_000);
  const committed = await store.commit({
    mediaId: id,
    expected: writeExpectation(snapshot, scope),
    rows: [row('new')],
    cleanup: { notBefore: due },
  });
  assert.equal(committed.status, 'committed');
  assert.equal(committed.removed.length, 1);
  assert.equal(
    (await store.pendingCleanup(id, scope.resizer, new Date(), 100)).length,
    0,
  );
  const { storage } = memoryStorage();
  const deleted: unknown[] = [];
  let fail = true;
  storage.delete = async (ref) => {
    if (fail) {
      throw new Error('offline');
    }
    deleted.push(ref);
  };
  const args = {
    media: store,
    storage,
    resizer: scope.resizer,
    mediaId: id,
    now: due,
  };
  const failed = await drainDeferredCleanup(args);
  assert.equal(failed.failed.length, 1);
  assert.equal(
    (await store.pendingCleanup(id, scope.resizer, due, 100)).length,
    1,
  );
  fail = false;
  const retried = await drainDeferredCleanup(args);
  assert.deepEqual(deleted, [{ key: 'old' }]);
  assert.equal(retried.deleted.length, 1);
  assert.equal(
    (await store.pendingCleanup(id, scope.resizer, due, 100)).length,
    0,
  );
});

test('revocation expedites retained URLs of its pipeline without touching another pipeline', async () => {
  const { id, store, snapshot } = await world([row('old')]);
  const future = new Date(Date.now() + 86_400_000);
  await store.commit({
    mediaId: id,
    expected: writeExpectation(snapshot, scope),
    rows: [row('current')],
    cleanup: { notBefore: future },
  });
  await model().updateOne(
    { _id: id },
    {
      $push: {
        resizeCleanup: {
          id: 'other-scope',
          resizer: scope.resizer,
          pipeline: 'other',
          ref: { key: 'other' },
          notBefore: future,
        },
      },
    },
  );
  const now = new Date();
  await store.invalidatePreviews({
    mediaId: id,
    ...scope,
    cleanup: { notBefore: now },
    revoke: true,
  });
  const pending = await store.pendingCleanup(id, scope.resizer, now, 100);
  assert.deepEqual(
    pending.map((entry) => entry.ref),
    [{ key: 'old' }, { key: 'current' }],
  );
  assert.equal(
    (await store.pendingCleanup(id, scope.resizer, future, 100)).length,
    3,
  );
});

test('a failing or still-referenced first cleanup entry does not starve later bounded drains', async () => {
  const { id, store } = await world();
  const now = new Date();
  const future = new Date(now.getTime() + 60_000);
  const entry = (id: string, key = id) => ({
    id,
    ...scope,
    ref: { key },
    notBefore: now,
  });
  await model().updateOne(
    { _id: id },
    {
      $set: {
        resizeCleanup: [
          entry('first'),
          entry('referenced', 'original'),
          entry('second'),
          { ...entry('future'), notBefore: future },
          { ...entry('other'), resizer: 'other' },
        ],
      },
    },
  );
  const { storage } = memoryStorage();
  const attempts: string[] = [];
  storage.delete = async (ref) => {
    const key = (ref as { key: string }).key;
    attempts.push(key);
    if (key === 'first') {
      throw new Error('unavailable');
    }
  };
  const reports = [];
  for (let i = 0; i < 4; i += 1) {
    const before = attempts.length;
    reports.push(
      await drainDeferredCleanup({
        media: new MongoMediaStore({ model: model() }),
        storage,
        mediaId: id,
        resizer: scope.resizer,
        now,
        limit: 1,
      }),
    );
    assert.ok(attempts.length - before <= 1, 'each drain respects its limit');
  }
  assert.deepEqual(attempts, ['first', 'second', 'first']);
  assert.equal(reports[0].failed.length, 1);
  assert.deepEqual(reports[1], { deleted: [], failed: [] });
  assert.deepEqual(reports[2], { deleted: [{ key: 'second' }], failed: [] });
  assert.deepEqual(
    (await store.loadMedia(id))?.resizeCleanup?.map(({ id }) => id).sort(),
    ['first', 'future', 'other', 'referenced'],
  );
});

test('concurrent cleanup selections rotate atomically and keep unacknowledged entries', async () => {
  const { id, store } = await world();
  const now = new Date();
  await model().updateOne(
    { _id: id },
    {
      $set: {
        resizeCleanup: ['a', 'b', 'c'].map((id) => ({
          id,
          ...scope,
          ref: { key: id },
          notBefore: now,
        })),
      },
    },
  );
  const batches = await Promise.all(
    [0, 1].map(() =>
      new MongoMediaStore({ model: model() }).pendingCleanup(
        id,
        scope.resizer,
        now,
        1,
      ),
    ),
  );
  assert.deepEqual(
    batches.flatMap((batch) => batch.map(({ id }) => id)).sort(),
    ['a', 'b'],
  );
  assert.deepEqual(
    (await store.pendingCleanup(id, scope.resizer, now, 1)).map(({ id }) => id),
    ['c'],
  );
  assert.equal((await store.loadMedia(id))?.resizeCleanup?.length, 3);
});

test('public revoke drains current and retained URLs with the unbounded safe-integer limit', async () => {
  const { id, store } = await world([row('current')]);
  const future = new Date(Date.now() + 86_400_000);
  await model().updateOne(
    { _id: id },
    {
      $set: {
        resizeCleanup: [
          {
            id: 'retired',
            ...scope,
            ref: { key: 'retired' },
            notBefore: future,
          },
          {
            id: 'other',
            ...scope,
            pipeline: 'other',
            ref: { key: 'other' },
            notBefore: future,
          },
        ],
      },
    },
  );
  const { storage, deleted } = memoryStorage({ withDelete: true });
  const resizer = await createResizer(
    {},
    {
      name: scope.resizer,
      storage,
      media: store,
      logger: silentLogger,
      profiles: {
        thumb: { geometry: { mode: 'inside', width: 10 }, formats: ['jpeg'] },
      },
      pipelines: { default: {} },
    },
  );
  const result = await resizer.revoke({
    mediaId: id,
    pipeline: scope.pipeline,
  });
  assert.equal(result.status, 'committed');
  assert.deepEqual(deleted.sort(), ['current', 'retired']);
  assert.deepEqual(result.failed, []);
  const fresh = await store.loadMedia(id);
  assert.equal(fresh?.previews?.length, 0);
  assert.deepEqual(
    fresh?.resizeCleanup?.map(({ id }) => id),
    ['other'],
  );
});

test('profile schema verification refuses a model that would discard revision fields', () => {
  const { generation: _generation, ...oldRow } =
    resizeMediaSchemaFragment.previews[0];
  const outdated = connection.model(
    'OutdatedRevisionMedia',
    new mongoose.Schema(
      {
        ...resizeMediaSchemaFragment,
        previews: [oldRow],
      },
      { minimize: false },
    ),
  );
  assert.throws(
    () => new MongoMediaStore({ model: outdated }).verify(),
    (error: unknown) =>
      error instanceof Error && error.message.includes('previews.generation'),
  );
});
