// Real Mongo coverage of the atomic media contract, schema casting and host model integration.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { writeExpectation } from '../../helpers/mediaRevision.ts';
import type { MediaLike, Preview } from '../../types.d.ts';
import { MongoMediaStore } from './media.ts';
import { resizeMediaSchemaFragment } from './mediaFragment.ts';

let server: MongoMemoryServer;
let connection: mongoose.Connection;
let sequence = 0;
type TestMedia = MediaLike & { _id: mongoose.Types.ObjectId };
const scope = { resizer: 'images', pipeline: 'avatar' };
before(async () => {
  server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose.createConnection(server.getUri()).asPromise();
});
after(async () => {
  await connection?.close();
  await server?.stop();
});

function model(
  previews: unknown = resizeMediaSchemaFragment.previews,
  extra: Record<string, unknown> = {},
) {
  return connection.model<TestMedia>(
    `AtomicMedia${sequence++}`,
    new mongoose.Schema<TestMedia>(
      {
        ...resizeMediaSchemaFragment,
        previews,
        ...extra,
      } as never,
      { minimize: false, strictQuery: 'throw' },
    ),
  );
}
function preview(key: string, identity = 'images:avatar:@thumb:jpeg'): Preview {
  return {
    identity,
    resizer: scope.resizer,
    pipeline: scope.pipeline,
    sizeKey: '@thumb',
    storageRef: { key },
    format: 'jpeg',
    contentType: 'image/jpeg',
    actualWidth: 16,
    actualHeight: 12,
    sourceRevision: 'v1',
    generation: '0:0',
    profileStamp: 'profile',
    origin: 'origin',
    encodeSig: 'recipe',
    bytes: 123,
    createdAt: new Date('2026-12-20T00:00:00Z'),
  };
}
async function fixture(previews: Preview[] = [], Media = model()) {
  const doc = await Media.create({
    original: {
      sourceRevision: 'v1',
      storageRef: { key: 'o' },
      width: 64,
      height: 48,
    },
    previews,
  });
  const id = String(doc._id);
  const store = new MongoMediaStore({ model: Media });
  const snapshot = async () => (await store.loadMedia(id)) as MediaLike;
  const commit = async (rows: Preview[]) =>
    store.commit({
      mediaId: id,
      expected: writeExpectation(await snapshot(), scope),
      rows,
    });
  return { Media, store, id, snapshot, commit };
}

test('one atomic batch keeps the first duplicate identity and every rendering field', async () => {
  const f = await fixture();
  const first = preview('first');
  const other = preview('other', 'images:avatar:@wide:jpeg');
  f.store.verify();
  const result = await f.commit([first, preview('duplicate'), other]);
  assert.equal(result.status, 'committed');
  assert.equal(result.stored.length, 2);
  const loaded = await f.snapshot();
  assert.deepEqual(
    loaded.previews?.map((r) => r.storageRef),
    [{ key: 'first' }, { key: 'other' }],
  );
  const row = loaded.previews?.[0];
  for (const field of [
    'identity',
    'sourceRevision',
    'generation',
    'profileStamp',
    'origin',
    'encodeSig',
    'bytes',
    'actualWidth',
    'actualHeight',
  ] as const) {
    assert.equal(row?.[field], first[field]);
  }
  assert.equal(row?.createdAt?.getTime(), first.createdAt?.getTime());
});

test('verified schemas round-trip originals, previews and deferred cleanup locators', async () => {
  const locator = { key: String, bucket: String };
  const variants = [
    model(),
    model([{ ...resizeMediaSchemaFragment.previews[0], storageRef: locator }], {
      original: { ...resizeMediaSchemaFragment.original, storageRef: locator },
      resizeCleanup: [
        { ...resizeMediaSchemaFragment.resizeCleanup[0], ref: locator },
      ],
    }),
  ];
  for (const Media of variants) {
    const store = new MongoMediaStore({ model: Media });
    store.verify();
    const originalRef = { key: 'source', bucket: 'private' };
    const oldRef = { key: 'old', bucket: 'public' };
    const newRef = { key: 'new', bucket: 'public' };
    const doc = await Media.create({
      original: {
        sourceRevision: 'v1',
        storageRef: originalRef,
        width: 64,
        height: 48,
      },
    });
    const id = String(doc._id);
    const snapshot = async () => (await store.loadMedia(id)) as MediaLike;
    const old = { ...preview('old'), storageRef: oldRef };
    const next = { ...preview('new'), storageRef: newRef };
    assert.equal(
      (
        await store.commit({
          mediaId: id,
          expected: writeExpectation(await snapshot(), scope),
          rows: [old],
        })
      ).status,
      'committed',
    );
    const due = new Date();
    assert.equal(
      (
        await store.commit({
          mediaId: id,
          expected: writeExpectation(await snapshot(), scope),
          rows: [next],
          cleanup: { notBefore: due },
        })
      ).status,
      'committed',
    );
    const reloaded = (await Media.findById(id).lean()) as unknown as MediaLike;
    assert.deepEqual(reloaded.original?.storageRef, originalRef);
    assert.deepEqual(reloaded.previews?.[0]?.storageRef, newRef);
    assert.deepEqual(reloaded.resizeCleanup?.[0]?.ref, oldRef);
    const pending = await store.pendingCleanup(id, scope.resizer, due, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(pending[0]?.ref)), oldRef);
    await store.acknowledgeCleanup(id, [pending[0].id]);
    assert.deepEqual((await snapshot()).resizeCleanup, []);
  }
});

test('two concurrent first renders leave one winner and one superseded batch', async () => {
  const f = await fixture();
  const expected = writeExpectation(await f.snapshot(), scope);
  const results = await Promise.all([
    f.store.commit({ mediaId: f.id, expected, rows: [preview('one')] }),
    f.store.commit({ mediaId: f.id, expected, rows: [preview('two')] }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [
    'committed',
    'superseded',
  ]);
  assert.equal((await f.snapshot()).previews?.length, 1);
});

test('replacement returns the exact pre-image and keeps unrelated identities', async () => {
  const old = preview('old');
  const other = preview('other', 'other-identity');
  const f = await fixture([old, other]);
  const result = await f.commit([preview('next')]);
  assert.equal(result.removed.length, 1);
  assert.deepEqual(result.removed[0].storageRef, old.storageRef);
  assert.deepEqual(
    (await f.snapshot()).previews?.map((r) => r.storageRef),
    [other.storageRef, { key: 'next' }],
  );
});

test('unknown row identities are rejected before any write', async () => {
  const f = await fixture();
  await assert.rejects(f.commit([{ ...preview('bad'), identity: undefined }]), {
    code: 'RESIZE_MEDIA_ROW_NOT_KEPT',
  });
  assert.equal((await f.snapshot()).previews?.length, 0);
});

test('schema cast failure leaves the complete batch and old rows unchanged', async () => {
  const f = await fixture([preview('old')]);
  await assert.rejects(
    f.commit([
      preview('good', 'another'),
      { ...preview('bad'), actualWidth: {} as number },
    ]),
    mongoose.Error.ValidationError,
  );
  assert.deepEqual(
    (await f.snapshot()).previews?.map((r) => r.storageRef),
    [{ key: 'old' }],
  );
});

test('opaque storage locators survive schema casting while undeclared strict fields are dropped', async () => {
  const f = await fixture();
  const storageRef = {
    bucket: 'public',
    key: 'next',
    nested: { zero: 0, empty: {} },
  };
  const next = {
    ...preview('ignored'),
    storageRef,
    undeclared: 'strip',
    filters: { blur: 2 },
    requestedWidth: 99,
    requestedHeight: 99,
    fit: true,
  };
  await f.commit([next]);
  const raw = (await f.Media.findById(f.id).lean()) as unknown as MediaLike;
  assert.deepEqual(raw.previews?.[0]?.storageRef, storageRef);
  for (const obsolete of [
    'filters',
    'requestedWidth',
    'requestedHeight',
    'fit',
  ]) {
    assert.equal(Object.hasOwn(raw.previews?.[0] ?? {}, obsolete), false);
  }
  assert.equal(
    (raw.previews?.[0] as unknown as { undeclared?: string } | undefined)
      ?.undeclared,
    undefined,
  );
});

test('loose preview schemas preserve custom metadata', async () => {
  const loose = new mongoose.Schema(
    { ...resizeMediaSchemaFragment.previews[0] },
    { strict: false },
  );
  const f = await fixture([], model([loose]));
  await f.commit([{ ...preview('next'), custom: { a: 1 } } as Preview]);
  const raw = (await f.Media.findById(f.id).lean()) as unknown as {
    previews: Array<{ custom: unknown }>;
  };
  assert.deepEqual(raw.previews[0].custom, { a: 1 });
});

for (const enabled of [true, false]) {
  test(`automatic preview ids follow the host schema: ${enabled}`, async () => {
    const rows = new mongoose.Schema(
      { ...resizeMediaSchemaFragment.previews[0] },
      { _id: enabled },
    );
    const f = await fixture([], model([rows]));
    await f.commit([preview('first')]);
    const raw = (await f.Media.findById(f.id).lean()) as unknown as {
      previews: Array<{ _id?: unknown }>;
    };
    assert.equal(raw.previews[0]._id != null, enabled);
  });
}

test('dimension-only commit fills an absent pair and preserves an existing numeric pair', async () => {
  const f = await fixture();
  await f.Media.updateOne(
    { _id: f.id },
    { $unset: { 'original.width': 1, 'original.height': 1 } },
  );
  await f.store.commit({
    mediaId: f.id,
    expected: writeExpectation(await f.snapshot(), scope),
    rows: [],
    backfillDims: { width: 80, height: 60 },
  });
  assert.equal((await f.snapshot()).original?.width, 80);
  await f.store.commit({
    mediaId: f.id,
    expected: writeExpectation(await f.snapshot(), scope),
    rows: [],
    backfillDims: { width: 999, height: 999 },
  });
  assert.equal((await f.snapshot()).original?.width, 80);
});

test('null array elements remain untouched by commit and invalidation', async () => {
  const f = await fixture([null as unknown as Preview, preview('old')]);
  await f.commit([preview('new')]);
  assert.equal((await f.snapshot()).previews?.[0], null);
  const result = await f.store.invalidatePreviews({ mediaId: f.id, ...scope });
  assert.equal(result.removed.length, 1);
  assert.deepEqual((await f.snapshot()).previews, [null]);
});

test('an identity starting with a dollar remains a literal value', async () => {
  const f = await fixture();
  await f.commit([preview('first', '$literal')]);
  await f.commit([preview('second', '$literal')]);
  assert.deepEqual(
    (await f.snapshot()).previews?.map((r) => r.storageRef),
    [{ key: 'second' }],
  );
});

test('schema verification rejects missing revision state and nonnumeric original dimensions', () => {
  const { resizeGenerations: _generations, ...withoutGenerations } =
    resizeMediaSchemaFragment;
  const missing = connection.model(
    `MissingGeneration${sequence++}`,
    new mongoose.Schema({ ...withoutGenerations }),
  );
  assert.throws(() => new MongoMediaStore({ model: missing }).verify(), {
    code: 'RESIZE_MONGO_MEDIA_MODEL_OUTDATED',
  });
  const wrongDimensions = model(resizeMediaSchemaFragment.previews, {
    original: {
      ...resizeMediaSchemaFragment.original,
      width: String,
    },
  });
  assert.throws(
    () => new MongoMediaStore({ model: wrongDimensions }).verify(),
    (error: unknown) =>
      error instanceof Error && error.message.includes('original.width'),
  );
});

test('schema verification rejects revision paths declared with incompatible types', () => {
  const wrongGeneration = model(resizeMediaSchemaFragment.previews, {
    resizeGenerations: String,
  });
  assert.throws(
    () => new MongoMediaStore({ model: wrongGeneration }).verify(),
    { code: 'RESIZE_MONGO_MEDIA_MODEL_OUTDATED' },
  );
  const wrongRow = model([
    { ...resizeMediaSchemaFragment.previews[0], generation: Number },
  ]);
  assert.throws(
    () => new MongoMediaStore({ model: wrongRow }).verify(),
    (error: unknown) =>
      error instanceof Error && error.message.includes('previews.generation'),
  );
});

test('a missing model is a setup failure rather than a deleted media result', async () => {
  const store = new MongoMediaStore({ getModel: () => undefined });
  await assert.rejects(store.loadMedia('m'), {
    code: 'RESIZE_MONGO_MODEL_MISSING',
  });
});

test('model getters resolve on each use and construction requires no database', async () => {
  let current: ReturnType<typeof model> | undefined;
  const store = new MongoMediaStore({ getModel: () => current });
  current = model();
  const doc = await current.create({
    original: { sourceRevision: 'v1', storageRef: { key: 'o' } },
  });
  assert.ok(await store.loadMedia(String(doc._id)));
  current = model();
  assert.equal(await store.loadMedia(String(doc._id)), null);
});
