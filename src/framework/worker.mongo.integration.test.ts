import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import LockModel from '@adaptivestone/framework/models/Lock.js';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { resizeMediaSchemaFragment } from '../drivers/mongo/mediaFragment.ts';
import { MongoTaskQueue } from '../drivers/mongo/taskQueue.ts';
import { ResizeSetupError } from '../errors.ts';
import { type Resizer, resetResizerForTests } from '../resizer.ts';
import {
  docMedia,
  fakeQueueDriver,
  memoryStorage,
} from '../testHelpers/fakes.ts';
import { makeResizeConfig } from '../testHelpers/resizeConfig.ts';
import type {
  FrameworkResizeConfig,
  MediaLike,
  ProfileCatalog,
} from '../types.d.ts';
import { runWorker } from '../worker.ts';
import ResizeTaskModel from './ResizeTaskModel.ts';
import { FrameworkResizer } from './resizer.ts';
import { runResizeWorker } from './worker.ts';

const logger = { info() {}, warn() {}, error() {} };
const bytes = await sharp({
  create: { width: 32, height: 24, channels: 3, background: '#08f' },
})
  .png()
  .toBuffer();
const profiles = {
  small: { geometry: { mode: 'width', width: 8 }, formats: ['webp'] },
  large: { geometry: { mode: 'width', width: 16 }, formats: ['webp'] },
} as const satisfies ProfileCatalog;
const timing = { idlePollMs: 5, leaseMs: 5000 };
let server: MongoMemoryServer;
let connection: mongoose.Connection;
let ResizeTask: mongoose.Model<Record<string, unknown>>;
let Lock: mongoose.Model<Record<string, unknown>>;
interface FileRecord extends MediaLike {
  _id: mongoose.Types.ObjectId;
}
let File: mongoose.Model<FileRecord>;
before(async () => {
  server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose.createConnection(server.getUri()).asPromise();
  const tasks = new mongoose.Schema(ResizeTaskModel.modelSchema, {
    timestamps: true,
    minimize: false,
  });
  ResizeTaskModel.initHooks(tasks);
  const locks = new mongoose.Schema(LockModel.modelSchema, {
    timestamps: true,
    minimize: false,
    statics: LockModel.modelStatics,
  });
  LockModel.initHooks(locks);
  ResizeTask = connection.model<Record<string, unknown>>('ResizeTask', tasks);
  Lock = connection.model<Record<string, unknown>>('Lock', locks);
  File = connection.model<FileRecord>(
    'File',
    new mongoose.Schema<FileRecord>(resizeMediaSchemaFragment, {
      minimize: false,
    }),
  );
  await Promise.all([ResizeTask.init(), Lock.init(), File.init()]);
});
beforeEach(async () => {
  resetResizerForTests();
  resetAppInstance();
  await Promise.all([
    ResizeTask.deleteMany({}),
    Lock.deleteMany({}),
    File.deleteMany({}),
  ]);
});
after(async () => {
  resetResizerForTests();
  resetAppInstance();
  await connection?.close();
  await server?.stop();
});
function install(
  configs: Record<string, FrameworkResizeConfig> = {},
  extraModels: Record<string, unknown> = {},
) {
  setAppInstance({
    getConfig: (name: string) =>
      configs[name] ??
      makeResizeConfig({
        formats: ['webp'],
        worker: { enabled: true },
        queues: {
          default: { driver: 'database', ...timing },
          bulk: { driver: 'database', ...timing },
        },
      }),
    getModel: (name: string) =>
      ({ ResizeTask, Lock, File, ...extraModels })[name as 'File'] ?? false,
    logger,
  } as never);
}
function file(id: string): MediaLike {
  return {
    id,
    original: {
      storageRef: { key: 'source' },
      sourceRevision: `source-${id}`,
      format: 'png',
      width: 32,
      height: 24,
    },
    previews: [],
  };
}
function memoryFiles() {
  let uploads = 0;
  return {
    storage: {
      download: async () => bytes,
      upload: async ({ key }: { key: string }) => {
        uploads++;
        return { key };
      },
      publicUrl: () => '/preview',
    },
    uploads: () => uploads,
  };
}
async function drain(
  resizers: Resizer[],
  query: object = {},
  queue: string | string[] = 'default',
) {
  const stop = new AbortController();
  const worker = runWorker({ logger, resizers, queue, signal: stop.signal });
  try {
    const until = Date.now() + 10000;
    while (
      await ResizeTask.exists({
        ...query,
        status: { $in: ['pending', 'processing'] },
      })
    ) {
      assert.ok(
        Date.now() < until,
        'the Framework profile worker did not finish',
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    stop.abort();
    await worker;
  }
}

test('one Framework worker serves two profile Resizers sharing the real Mongo queue', async () => {
  install();
  const tasks = new MongoTaskQueue({ model: ResizeTask, timing, logger });
  const first = file(new mongoose.Types.ObjectId().toString());
  const second = file(new mongoose.Types.ObjectId().toString());
  const a = memoryFiles();
  const b = memoryFiles();
  const main = new FrameworkResizer({
    profiles,
    storage: a.storage,
    media: docMedia(new Map([[String(first.id), first]])),
    tasks,
  });
  const listings = new FrameworkResizer({
    profiles,
    name: 'listings',
    storage: b.storage,
    media: docMedia(new Map([[String(second.id), second]])),
    tasks,
  });
  assert.equal(
    (await main.ensure(String(first.id), ['small'], { mode: 'queue' }))[0]
      .status,
    'accepted',
  );
  assert.equal(
    (await listings.ensure(String(second.id), ['large'], { mode: 'queue' }))[0]
      .status,
    'accepted',
  );
  await drain([main, listings]);
  assert.equal(a.uploads(), 1);
  assert.equal(b.uploads(), 1);
  assert.equal(main.read(first, ['small'])[0].status, 'ready');
  assert.equal(listings.read(second, ['large'])[0].status, 'ready');
  assert.deepEqual(
    (await ResizeTask.find({}).lean()).map((row) => row.resizer).sort(),
    ['default', 'listings'],
  );
});

test('the configured bulk queue remains pending until a bulk worker serves its compiled profile', async () => {
  install();
  const media = file(new mongoose.Types.ObjectId().toString());
  const files = memoryFiles();
  const images = new FrameworkResizer({
    profiles,
    storage: files.storage,
    media: docMedia(new Map([[String(media.id), media]])),
  });
  await images.ensure(String(media.id), ['large'], {
    mode: 'queue',
    queue: 'bulk',
  });
  const stop = new AbortController();
  const worker = runWorker({ logger, resizers: [images], signal: stop.signal });
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    stop.abort();
    await worker;
  }
  assert.equal(files.uploads(), 0);
  assert.equal((await ResizeTask.findOne({}).lean())?.status, 'pending');
  await drain([images], {}, 'bulk');
  assert.equal(images.read(media, ['large'])[0].status, 'ready');
});

test('runResizeWorker discovers a config-wired profile Resizer and exits on SIGTERM after commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'resize-framework-profiles-'));
  install({
    resize: makeResizeConfig({
      worker: { enabled: true },
      queues: { default: { driver: 'database', ...timing } },
      storage: {
        driver: 'local',
        rootDir: join(root, 'public'),
        publicBaseUrl: '/media',
      },
    }),
  });
  try {
    const images = new FrameworkResizer({ profiles });
    const original = await images.uploadOriginal({
      body: bytes,
      visibility: 'private',
    });
    const media = await File.create({ original });
    assert.equal(
      (await images.ensure(String(media.id), ['small'], { mode: 'queue' }))[0]
        .status,
      'accepted',
    );
    images.hook('afterTaskComplete', () => {
      process.emit('SIGTERM');
    });
    const timeout = setTimeout(() => process.emit('SIGTERM'), 5000);
    try {
      assert.equal(await runResizeWorker(), true);
    } finally {
      clearTimeout(timeout);
    }
    const stored = await File.findById(media.id).lean().orFail();
    assert.equal(images.read(stored, ['small'])[0].status, 'ready');
    assert.equal(
      (await ResizeTask.findOne({ fileId: media._id }).lean())?.status,
      'completed',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('named Framework config files share process queues while keeping their own media and recipes', async () => {
  install({
    resize: makeResizeConfig({
      worker: { enabled: true },
      queues: { default: { driver: 'database', ...timing } },
    }),
    resizeListings: makeResizeConfig({
      encode: { formats: { webp: { quality: 40 } } },
    }),
  });
  const a = file(new mongoose.Types.ObjectId().toString());
  const b = file(new mongoose.Types.ObjectId().toString());
  const files = memoryFiles();
  const images = new FrameworkResizer({
    profiles,
    storage: files.storage,
    media: docMedia(new Map([[String(a.id), a]])),
  });
  const listings = new FrameworkResizer({
    profiles,
    name: 'listings',
    configName: 'resizeListings',
    storage: files.storage,
    media: docMedia(new Map([[String(b.id), b]])),
  });
  await images.ensure(String(a.id), ['small'], { mode: 'queue' });
  await listings.ensure(String(b.id), ['small'], { mode: 'queue' });
  assert.equal(images.tasks, listings.tasks);
  const pending = await ResizeTask.find({}).lean();
  const recipes = pending.map(
    (row) => (row.previews as unknown as { recipe: string }[])[0].recipe,
  );
  assert.notEqual(recipes[0], recipes[1]);
  await drain([images, listings]);
  assert.equal(a.previews?.[0].resizer, 'default');
  assert.equal(b.previews?.[0].resizer, 'listings');
});

test('FrameworkMediaStore commits each profile identity once under concurrent inline ensure', async () => {
  install();
  const files = memoryStorage();
  const images = new FrameworkResizer({
    profiles,
    storage: files.storage,
    tasks: false,
  });
  const original = await images.uploadOriginal({
    body: bytes,
    visibility: 'private',
  });
  const media = await File.create({ original });
  await Promise.all(
    Array.from({ length: 3 }, () =>
      images.ensure(String(media.id), ['small'], { mode: 'inline' }),
    ),
  );
  const stored = await File.findById(media.id).lean().orFail();
  assert.equal((stored.previews as unknown[]).length, 1);
  assert.equal(images.read(stored, ['small'])[0].status, 'ready');
});

test('a named backend routed to a broker retains distinct compiled demand beside the database lane', async () => {
  const broker = fakeQueueDriver();
  install({
    resize: makeResizeConfig({
      worker: { enabled: true },
      queues: {
        default: {
          driver: 'sqs',
          queueUrl: 'https://example.invalid/queue',
          ...timing,
        },
        bulk: { driver: 'database', ...timing },
      },
    }),
  });
  const media = file(new mongoose.Types.ObjectId().toString());
  const files = memoryFiles();
  const images = new FrameworkResizer({
    profiles,
    storage: files.storage,
    media: docMedia(new Map([[String(media.id), media]])),
    drivers: { queue: { sqs: broker } },
  });
  const bulk = await images.ensure(String(media.id), ['large'], {
    mode: 'queue',
    queue: 'bulk',
  });
  const own = await images.readAndQueue(media, ['small']);
  assert.equal(bulk[0].status, 'accepted');
  assert.equal(own.demand[0].status, 'accepted');
  assert.equal(broker.built[0].rows[0].task.previews[0].profile, 'small');
  await drain([images], {}, ['default', 'bulk']);
  assert.deepEqual(
    images.read(media, ['small', 'large']).map((row) => row.status),
    ['ready', 'ready'],
  );
});

test('Framework verification refuses a media schema missing commit revision fields', async () => {
  const OldFile = connection.model(
    'OldFile',
    new mongoose.Schema(
      { original: { storageRef: Object }, previews: [] },
      { minimize: false },
    ),
  );
  install(
    { resize: makeResizeConfig({ mediaModelName: 'OldFile', queue: false }) },
    { OldFile },
  );
  const images = new FrameworkResizer({
    profiles,
    storage: memoryStorage().storage,
  });
  await assert.rejects(
    images.verify(),
    (error: unknown) =>
      error instanceof ResizeSetupError &&
      error.code === 'RESIZE_MONGO_MEDIA_MODEL_OUTDATED',
  );
});
