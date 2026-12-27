import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { createResizer, hasOriginal } from '../../index.ts';
import { resetResizerForTests } from '../../resizer.ts';
import { docMedia, memoryStorage } from '../../testHelpers/fakes.ts';
import type { MediaLike, ProfileCatalog } from '../../types.d.ts';
import { runWorker } from '../../worker.ts';
import { LocalFsStorage } from '../fs.ts';
import { createResizeModels, mongoParts } from './index.ts';
import { resizeMediaSchemaFragment } from './mediaFragment.ts';

const logger = { info() {}, warn() {}, error() {} };
const bytes = await sharp({
  create: { width: 64, height: 48, channels: 3, background: '#36c' },
})
  .png()
  .toBuffer();
const profiles = {
  small: {
    mode: 'inside',
    width: 10,
    formats: ['webp'],
    stale: 'same-source-and-pipeline',
  },
  large: {
    mode: 'inside',
    width: 30,
    height: 30,
    formats: ['webp'],
  },
  marked: {
    mode: 'inside',
    width: 10,
    formats: ['webp'],
    pipeline: 'watermark',
  },
} as const satisfies ProfileCatalog;
let server: MongoMemoryServer;
let connection: mongoose.Connection;
interface FileRecord extends MediaLike {
  _id: mongoose.Types.ObjectId;
}
let File: mongoose.Model<FileRecord>;
before(async () => {
  server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose
    .createConnection(server.getUri(), { autoIndex: false })
    .asPromise();
  File = connection.model<FileRecord>(
    'File',
    new mongoose.Schema<FileRecord>(resizeMediaSchemaFragment, {
      minimize: false,
    }),
  );
  const { ResizeTask, ResizeLock } = createResizeModels(connection);
  await Promise.all([
    File.createCollection(),
    ResizeTask.createCollection(),
    ResizeLock.createCollection(),
  ]);
  await Promise.all([ResizeTask.createIndexes(), ResizeLock.createIndexes()]);
});
beforeEach(async () => {
  await Promise.all(
    Object.values(connection.models).map((model) => model.deleteMany({})),
  );
});
afterEach(resetResizerForTests);
after(async () => {
  await connection?.close();
  await server?.stop();
});

async function mongoWorld(
  over: { quality?: number; queue?: boolean; name?: string } = {},
) {
  const files = memoryStorage({ withDelete: true });
  const parts = mongoParts(connection, {
    mediaModel: File,
    timing: { idlePollMs: 5, leaseMs: 5000 },
    logger,
  });
  const build = (quality = over.quality ?? 75) =>
    createResizer(
      { encode: { formats: { webp: { quality } } } },
      {
        name: over.name ?? 'images',
        profiles,
        logger,
        storage: files.storage,
        media: parts.media,
        tasks: over.queue === false ? undefined : parts.tasks,
        pipelines: {
          default: {},
          watermark: { version: '1', steps: [(raster) => raster] },
        },
      },
    );
  const images = await build();
  const original = await images.uploadOriginal({
    body: bytes,
    visibility: 'private',
  });
  const file = await File.create({ original, previews: [] });
  return { images, file, parts, build, ...files };
}
async function drain(
  images: Awaited<ReturnType<typeof createResizer>>,
  mediaId: string,
) {
  const stop = new AbortController();
  const worker = runWorker({ logger, resizers: [images], signal: stop.signal });
  try {
    const until = Date.now() + 10000;
    while (
      await connection.models.ResizeTask.exists({
        fileId: mediaId,
        status: { $in: ['pending', 'processing'] },
      })
    ) {
      assert.ok(
        Date.now() < until,
        'the profile worker did not drain its demand',
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    stop.abort();
    await worker;
  }
}

test('an eager profile factory needs no Framework application or queue', async () => {
  const docs = new Map<string, MediaLike>();
  const files = memoryStorage();
  const images = await createResizer(
    {},
    {
      profiles: { small: profiles.small },
      logger,
      storage: files.storage,
      media: docMedia(docs),
    },
  );
  const original = await images.uploadOriginal({
    body: bytes,
    visibility: 'private',
  });
  const file: MediaLike = { id: 'memory', original, previews: [] };
  docs.set('memory', file);
  assert.equal(images.read(file, ['small'])[0].status, 'missing');
  assert.equal(
    (await images.ensure('memory', ['small'], { mode: 'inline' })).results[0]
      .status,
    'created',
  );
  const view = images.read(file, ['small'])[0];
  assert.equal(view.status, 'ready');
  if (view.status === 'ready') {
    assert.equal(view.width, 10);
  }
  assert.equal(
    (await images.ensure('memory', ['small'], { mode: 'queue' })).results[0]
      .status,
    'alreadyReady',
  );
});

test('Mongo drivers retain both queued profiles and the core worker commits their recipes', async () => {
  const s = await mongoWorld();
  const first = await s.images.readAndQueue(s.file, ['small']);
  const [second] = (
    await s.images.ensure(String(s.file.id), ['large'], {
      mode: 'queue',
    })
  ).results;
  assert.equal(first.results[0].status, 'accepted');
  assert.equal(second.status, 'accepted');
  if (first.results[0].status === 'accepted' && second.status === 'accepted') {
    assert.equal(first.results[0].taskId, second.taskId);
  }
  assert.equal(
    await connection.models.ResizeTask.countDocuments({ active: true }),
    1,
  );
  await drain(s.images, String(s.file.id));
  const stored = await File.findById(s.file.id).lean().orFail();
  assert.deepEqual(
    s.images.read(stored, ['small', 'large']).map((row) => row.status),
    ['ready', 'ready'],
  );
  const rows = stored.previews as unknown as {
    sizeKey: string;
    sourceRevision: string;
    encodeSig: string;
  }[];
  assert.deepEqual(rows.map((row) => row.sizeKey).sort(), ['@large', '@small']);
  assert.ok(rows.every((row) => row.sourceRevision && row.encodeSig));
  assert.deepEqual(
    (
      await s.images.ensure(String(s.file.id), ['small', 'large'], {
        mode: 'inline',
      })
    ).results.map((row) => row.status),
    ['alreadyReady', 'alreadyReady'],
  );
});

test('pipeline invalidation increments its generation and lazy demand only rebuilds that pipeline', async () => {
  const s = await mongoWorld();
  await s.images.ensure(String(s.file.id), ['small', 'marked'], {
    mode: 'inline',
  });
  const before = await File.findById(s.file.id).orFail();
  const removed = await s.images.invalidate({
    mediaId: String(before.id),
    pipeline: 'watermark',
  });
  assert.equal(removed.length, 1);
  const snapshot = await File.findById(s.file.id).lean().orFail();
  assert.deepEqual(
    s.images.read(snapshot, ['small', 'marked']).map((row) => row.status),
    ['ready', 'missing'],
  );
  const lazy = await s.images.readAndQueue(snapshot, ['small', 'marked']);
  assert.deepEqual(
    lazy.results.map((row) => row.status),
    ['alreadyReady', 'accepted'],
  );
  await drain(s.images, String(s.file.id));
  const stored = await File.findById(s.file.id).lean().orFail();
  assert.deepEqual(
    s.images.read(stored, ['small', 'marked']).map((row) => row.status),
    ['ready', 'ready'],
  );
});

test('a quality-only recipe change serves opt-in stale output until an inline ensure replaces it', async () => {
  const s = await mongoWorld({ queue: false, quality: 40 });
  await s.images.ensure(String(s.file.id), ['small'], { mode: 'inline' });
  const images = await s.build(90);
  const before = await File.findById(s.file.id).lean().orFail();
  assert.equal(images.read(before, ['small'])[0].status, 'stale');
  assert.equal(
    (await images.ensure(String(s.file.id), ['small'], { mode: 'inline' }))
      .results[0].status,
    'created',
  );
  const after = await File.findById(s.file.id).lean().orFail();
  assert.equal(images.read(after, ['small'])[0].status, 'ready');
  assert.equal((after.previews as unknown[]).length, 1);
});

test('re-adoption issues a new source revision and a queued ensure rebuilds its profile', async () => {
  const s = await mongoWorld();
  await s.images.ensure(String(s.file.id), ['small'], { mode: 'inline' });
  const file = await File.findById(s.file.id).orFail();
  const oldRevision = (file.original as { sourceRevision: string })
    .sourceRevision;
  file.set(
    'original',
    await s.images.adoptOriginal({
      storageRef: (file.original as { storageRef: unknown }).storageRef,
    }),
  );
  await file.save();
  assert.notEqual(
    (file.original as { sourceRevision: string }).sourceRevision,
    oldRevision,
  );
  assert.equal(s.images.read(file, ['small'])[0].status, 'missing');
  assert.equal(
    (await s.images.ensure(String(file.id), ['small'], { mode: 'queue' }))
      .results[0].status,
    'accepted',
  );
  await drain(s.images, String(file.id));
  assert.equal(
    s.images.read(await File.findById(file.id).lean().orFail(), ['small'])[0]
      .status,
    'ready',
  );
});

test('a bare locator without a source revision requires adoption before any rendering', async () => {
  const s = await mongoWorld();
  await File.updateOne(
    { _id: s.file._id },
    { $unset: { 'original.sourceRevision': 1 } },
  );
  const file = await File.findById(s.file.id).lean().orFail();
  assert.equal(hasOriginal(file), true);
  assert.equal(s.images.read(file, ['small'])[0].status, 'unavailable');
  const [result] = (
    await s.images.ensure(String(s.file.id), ['small'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.reason, 'RESIZE_MEDIA_REVISION_MISSING');
  }
});

test('local filesystem storage works with the same profile factory and shipped Mongo media driver', async () => {
  const root = await mkdtemp(join(tmpdir(), 'resize-profile-fs-'));
  try {
    const parts = mongoParts(connection, { mediaModel: File, logger });
    const images = await createResizer(
      {},
      {
        profiles: { small: profiles.small },
        logger,
        storage: new LocalFsStorage({
          rootDir: join(root, 'public'),
          publicBaseUrl: '/media',
        }),
        media: parts.media,
      },
    );
    const original = await images.uploadOriginal({
      body: bytes,
      visibility: 'private',
    });
    const file = await File.create({ original });
    assert.equal(
      (await images.ensure(String(file.id), ['small'], { mode: 'inline' }))
        .results[0].status,
      'created',
    );
    const read = images.read(await File.findById(file.id).lean().orFail(), [
      'small',
    ])[0];
    assert.equal(read.status, 'ready');
    if (read.status === 'ready') {
      assert.match(read.url, /^\/media\/.+\.webp$/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the media schema keeps empty storage metadata and does not invent an original', async () => {
  const file = await File.create({});
  assert.equal(hasOriginal(file), false);
  file.set('original', {
    storageRef: { key: 'o', metadata: {} },
    sourceRevision: 'revision',
  });
  await file.save();
  const stored = await File.findById(file.id).lean().orFail();
  assert.deepEqual(
    (stored.original as { storageRef: { metadata: unknown } }).storageRef
      .metadata,
    {},
  );
});
