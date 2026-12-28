import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { drainDeferredCleanup } from '../../cleanup.ts';
import { cleanupDeadline, cleanupNow } from '../../helpers/cleanupClock.ts';
import { writeExpectation } from '../../helpers/mediaRevision.ts';
import { createResizer } from '../../index.ts';
import { memoryStorage, silentLogger } from '../../testHelpers/fakes.ts';
import type { MediaLike, Preview } from '../../types.d.ts';
import { MongoMediaStore } from './media.ts';
import { resizeMediaSchemaFragment } from './mediaFragment.ts';

let server: MongoMemoryServer;
let connection: mongoose.Connection;
before(async () => {
  server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose.createConnection(server.getUri()).asPromise();
});
after(async () => {
  await connection?.close();
  await server?.stop();
});

const scope = { resizer: 'default', pipeline: 'default' };
const row = (key: string): Preview => ({
  identity: 'default:default:@thumb:jpeg',
  ...scope,
  sizeKey: '@thumb',
  format: 'jpeg',
  contentType: 'image/jpeg',
  sourceRevision: 'v1',
  generation: '0:0',
  profileStamp: 'stamp',
  origin: 'origin',
  encodeSig: 'recipe',
  storageRef: { key },
});
async function world() {
  const model =
    connection.models.ClockMedia ??
    connection.model(
      'ClockMedia',
      new mongoose.Schema(resizeMediaSchemaFragment, { minimize: false }),
    );
  const doc = await model.create({
    original: { sourceRevision: 'v1', storageRef: { key: 'original' } },
    previews: [row('old')],
  });
  const media = new MongoMediaStore({ model });
  const mediaId = String(doc._id);
  const snapshot = (await media.loadMedia(mediaId)) as MediaLike;
  return { media, mediaId, model, snapshot };
}
async function serverTime(): Promise<Date> {
  assert.ok(connection.db);
  const hello = await connection.db.admin().command({ hello: 1 });
  return hello.localTime as Date;
}

test('retention starts at the Mongo write and ignores the application clock', async () => {
  const { media, mediaId, snapshot } = await world();
  const retention = 60_000;
  const deadline = cleanupDeadline(retention);
  // Simulate a skewed app clock and a delayed command without changing global timers.
  deadline.setTime(deadline.getTime() + 3_600_000);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const before = await serverTime();
  const result = await media.commit({
    mediaId,
    expected: writeExpectation(snapshot, scope),
    rows: [row('new')],
    cleanup: { notBefore: deadline },
  });
  const after = await serverTime();
  assert.equal(result.status, 'committed');
  const saved = (await media.loadMedia(mediaId))?.resizeCleanup?.[0];
  assert.ok(saved);
  assert.ok(+saved.notBefore >= +before + retention);
  assert.ok(+saved.notBefore <= +after + retention);

  const skewedNow = cleanupNow();
  skewedNow.setTime(skewedNow.getTime() + 3_600_000);
  assert.deepEqual(
    await media.pendingCleanup(mediaId, 'default', skewedNow, 10),
    [],
  );
  // A caller-supplied now remains authoritative for deterministic drains.
  assert.equal(
    (
      await media.pendingCleanup(
        mediaId,
        'default',
        new Date(+after + retention + 1),
        10,
      )
    ).length,
    1,
  );
});

test('zero retention is immediately due and direct absolute deadlines remain absolute', async () => {
  const { media, mediaId, snapshot } = await world();
  const absolute = new Date(0);
  await media.commit({
    mediaId,
    expected: writeExpectation(snapshot, scope),
    rows: [row('new')],
    cleanup: { notBefore: absolute },
  });
  const saved = (await media.loadMedia(mediaId))?.resizeCleanup?.[0];
  assert.ok(saved);
  assert.equal(+saved.notBefore, +absolute);
  await media.invalidatePreviews({
    mediaId,
    ...scope,
    cleanup: { notBefore: cleanupDeadline(0) },
    revoke: true,
  });
  const { storage, deleted } = memoryStorage({ withDelete: true });
  const result = await drainDeferredCleanup({
    media,
    storage,
    mediaId,
    resizer: 'default',
  });
  assert.equal(result.failed.length, 0);
  assert.deepEqual(deleted, ['old', 'new']);
  assert.deepEqual((await media.loadMedia(mediaId))?.resizeCleanup, []);
});

test('revoke deletes the files when the application clock is behind and the model reads no server time', async (t) => {
  const { mediaId, model: real } = await world();
  // A minimal host model: findById resolves with the document and is no Mongoose query.
  const minimal = new MongoMediaStore({
    model: {
      schema: real.schema,
      findById: async (id: string) => real.findById(id),
      findOneAndUpdate: async (
        ...args: Parameters<typeof real.findOneAndUpdate>
      ) => real.findOneAndUpdate(...args),
    } as never,
  });
  const { storage, deleted } = memoryStorage({ withDelete: true });
  const images = await createResizer(
    {},
    {
      media: minimal,
      storage,
      logger: silentLogger,
      profiles: { thumb: { mode: 'inside', width: 10 } },
    },
  );
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 60_000 });
  const result = await images.revoke({ mediaId });
  assert.equal(result.status, 'committed');
  assert.deepEqual(deleted, ['old']);
});

test('revoke deletes the files of a media whose schema hook needs the whole document', async () => {
  const schema = new mongoose.Schema(resizeMediaSchemaFragment, {
    minimize: false,
  });
  schema.post('init', (doc) => {
    const { original, previews } = doc as unknown as MediaLike;
    assert.ok(original?.storageRef && Array.isArray(previews));
  });
  const model = connection.model('HookedMedia', schema);
  const doc = await model.create({
    original: { sourceRevision: 'v1', storageRef: { key: 'original' } },
    previews: [row('old')],
  });
  const { storage, deleted } = memoryStorage({ withDelete: true });
  const images = await createResizer(
    {},
    {
      media: new MongoMediaStore({ model }),
      storage,
      logger: silentLogger,
      profiles: { thumb: { mode: 'inside', width: 10 } },
    },
  );
  await images.revoke({ mediaId: String(doc._id) });
  assert.deepEqual(deleted, ['old']);
});

test('cleanup keeps a file that a live preview names by a typed binary locator', async () => {
  const locator = () => new mongoose.Schema({ key: Buffer }, { _id: false });
  const Mixed = mongoose.Schema.Types.Mixed;
  const model = connection.model(
    'BinaryLocatorMedia',
    new mongoose.Schema(
      {
        original: Mixed,
        previews: [
          new mongoose.Schema(
            { storageRef: locator() },
            { _id: false, strict: false },
          ),
        ],
        resizeCleanup: [
          new mongoose.Schema(
            {
              id: String,
              resizer: String,
              pipeline: String,
              ref: locator(),
              notBefore: Date,
            },
            { _id: false },
          ),
        ],
      },
      { minimize: false },
    ),
  );
  const entry = (id: string) => ({
    id,
    resizer: 'default',
    pipeline: 'default',
    ref: { key: Buffer.from(id) },
    notBefore: new Date(0),
  });
  const doc = await model.create({
    previews: [{ storageRef: { key: Buffer.from('live') } }],
    resizeCleanup: [entry('live'), entry('retired')],
  });
  const deleted: unknown[] = [];
  const { storage } = memoryStorage({ withDelete: true });
  storage.delete = async (ref) => {
    const { key } = ref as { key: unknown };
    deleted.push([Buffer.isBuffer(key), String(key)]);
  };
  // First one entry of the two, which takes the path that rotates the batch, then the rest.
  for (const limit of [1, 1, 100]) {
    await drainDeferredCleanup({
      media: new MongoMediaStore({ model }),
      storage,
      mediaId: String(doc._id),
      resizer: 'default',
      limit,
    });
  }
  // The storage driver gets the type the host schema declares, as from loadMedia.
  assert.deepEqual(deleted, [[true, 'retired']]);
});
