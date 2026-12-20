import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { drainDeferredCleanup } from '../../cleanup.ts';
import { generationOf, writeExpectation } from '../../helpers/mediaRevision.ts';
import { memoryStorage } from '../../testHelpers/fakes.ts';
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
