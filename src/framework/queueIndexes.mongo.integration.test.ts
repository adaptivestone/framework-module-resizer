import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import LockModel from '@adaptivestone/framework/models/Lock.js';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import type { ResizeStorage } from '../contracts/storage.ts';
import type { TaskQueue } from '../contracts/taskQueue.ts';
import { gateKey } from '../lockKeys.ts';
import { resetResizerForTests } from '../resizer.ts';
import { docMedia } from '../testHelpers/fakes.ts';
import { makeResizeConfig } from '../testHelpers/resizeConfig.ts';
import type { MediaLike } from '../types.d.ts';
import { appLogger } from './app.ts';
import { FrameworkDatabase } from './database.ts';
import { FrameworkLockStore } from './locks.ts';
import ResizeTaskModel from './ResizeTaskModel.ts';
import { FrameworkResizer } from './resizer.ts';

const storage: ResizeStorage = {
  download: async () => Buffer.alloc(0),
  upload: async ({ key }) => ({ key }),
  publicUrl: () => '',
};

/** The task queue's verify(); the database task queue always has one. */
async function verifyTasks(tasks: TaskQueue): Promise<void> {
  assert.ok(tasks.verify, 'the database task queue has verify()');
  await tasks.verify();
}

function hasExactKey(key: unknown, expected: Record<string, number>): boolean {
  return JSON.stringify(key) === JSON.stringify(expected);
}

async function createFixture(name: string) {
  const server = await MongoMemoryServer.create({
    instance: { ip: '127.0.0.1' },
  });
  const dbName = `resize_${name}_${process.pid}_${Date.now()}`;
  const connection = await mongoose
    .createConnection(server.getUri(), { autoIndex: false, dbName })
    .asPromise();

  const taskSchema = new mongoose.Schema(ResizeTaskModel.modelSchema, {
    timestamps: true,
    minimize: false,
    autoIndex: false,
    statics: ResizeTaskModel.modelStatics,
  });
  ResizeTaskModel.initHooks(taskSchema);
  const lockSchema = new mongoose.Schema(LockModel.modelSchema, {
    timestamps: true,
    minimize: false,
    autoIndex: false,
    statics: LockModel.modelStatics,
  });
  LockModel.initHooks(lockSchema);

  const taskModel = connection.model(
    `ResizeTask_${name}_${process.pid}`,
    taskSchema,
    `resize_tasks_${name}_${process.pid}`,
  );
  const lockModel = connection.model(
    `Lock_${name}_${process.pid}`,
    lockSchema,
    `locks_${name}_${process.pid}`,
  );
  await Promise.all([
    taskModel.createCollection(),
    lockModel.createCollection(),
  ]);

  setAppInstance({
    getConfig: () =>
      makeResizeConfig({ queues: { default: { driver: 'database' } } }),
    getModel: (modelName: string) => {
      if (modelName === 'ResizeTask') {
        return taskModel;
      }
      if (modelName === 'Lock') {
        return lockModel;
      }
      return undefined;
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);

  // The app's database task queue, as a FrameworkResizer builds it from src/config/resize.ts.
  // The callers' try/finally starts only once this returns, so a failure here closes the fixture
  // itself: a leaked server or connection would keep the test file from exiting.
  let tasks: TaskQueue | undefined;
  try {
    tasks = FrameworkDatabase.fromConfig(
      { driver: 'framework', configName: 'resize' },
      { logger: appLogger, where: 'test' },
    ).taskQueue?.({
      queues: ['default'],
      getTiming: () => undefined,
      logger: appLogger,
    });
    assert.ok(tasks, 'the framework database builds a task queue');
  } catch (err) {
    await closeFixture({ connection, server });
    throw err;
  }
  return {
    server,
    connection,
    taskModel,
    lockModel,
    locks: new FrameworkLockStore(),
    tasks,
  };
}

async function closeFixture(fixture: {
  connection: mongoose.Connection;
  server: MongoMemoryServer;
}) {
  resetResizerForTests();
  resetAppInstance();
  await fixture.connection.close().catch(() => {});
  await fixture.server.stop().catch(() => {});
}

test('resizer operations do not create secondary indexes when autoIndex is disabled', async () => {
  const fixture = await createFixture('no_effects');
  try {
    const mediaId = new mongoose.Types.ObjectId().toString();
    const added = await fixture.tasks.add({
      resizer: 'default',
      queue: 'default',
      mediaId,
      pipeline: 'default',
      previews: [
        {
          profile: 'thumb',
          sizeKey: '@thumb',
          format: 'webp',
          recipe: 'recipe-v1',
          sourceRevision: 'source-v1',
          generation: '0:0',
        },
      ],
    });
    assert.equal(added.status, 'added');
    assert.ok(added.taskId);
    // verify() reads the indexes and reports the missing gate index; it creates none.
    await assert.rejects(
      verifyTasks(fixture.tasks),
      (error: Error & { code?: string }) =>
        error.code === 'RESIZE_MONGO_INDEX_MISSING',
    );
    const gate = gateKey('default', 'default', mediaId, 'default');
    assert.equal(await fixture.locks.acquire(gate, 'g1', 60_000), true);
    const claimed = await fixture.tasks.claim('default', 60_000);
    assert.ok(claimed);
    assert.equal(await fixture.tasks.renew(claimed, 60_000), true);
    assert.equal(
      await fixture.tasks.fail(
        claimed,
        { retryAt: new Date(Date.now() - 1000) },
        'retry',
      ),
      true,
    );
    const retried = await fixture.tasks.claim('default', 60_000);
    assert.ok(retried);
    assert.equal(await fixture.tasks.complete(retried), true);
    assert.equal(await fixture.locks.release(gate, 'g1'), true);

    assert.deepEqual(
      (await fixture.taskModel.collection.listIndexes().toArray()).map(
        ({ key }) => key,
      ),
      [{ _id: 1 }],
    );
    assert.deepEqual(
      (await fixture.lockModel.collection.listIndexes().toArray()).map(
        ({ key }) => key,
      ),
      [{ _id: 1 }],
    );
  } finally {
    await closeFixture(fixture);
  }
});

test('prepared indexes enforce the gate: concurrent adds create one active row', async () => {
  const fixture = await createFixture('prepared');
  try {
    await Promise.all([
      fixture.taskModel.createIndexes(),
      fixture.lockModel.createIndexes(),
    ]);

    const taskIndexes = await fixture.taskModel.collection
      .listIndexes()
      .toArray();
    const gate = taskIndexes.find(({ key }) =>
      hasExactKey(key, { resizer: 1, fileId: 1, pipeline: 1, queue: 1 }),
    );
    assert.ok(gate, 'fixture should create the gate index');
    assert.equal(
      taskIndexes.some(({ key }) =>
        hasExactKey(key, { fileId: 1, pipeline: 1, requestKey: 1 }),
      ),
      false,
      'the request-key index is gone',
    );
    assert.ok(
      taskIndexes.some(({ key }) =>
        hasExactKey(key, { queue: 1, status: 1, availableAt: 1 }),
      ),
      'fixture should create the queue-scoped claim index',
    );
    const oldLeaseIndexes: Record<string, number>[] = [
      { queue: 1, status: 1, createdAt: 1 },
      { status: 1, createdAt: 1 },
    ];
    for (const old of oldLeaseIndexes) {
      assert.equal(
        taskIndexes.some(({ key }) => hasExactKey(key, old)),
        false,
        `the old lease index ${JSON.stringify(old)} is gone`,
      );
    }
    assert.equal(gate.unique, true);
    assert.deepEqual(gate.partialFilterExpression, { active: true });
    // The prepared collection passes verify().
    await verifyTasks(fixture.tasks);

    const mediaId = new mongoose.Types.ObjectId().toString();
    const request = {
      resizer: 'default',
      queue: 'default',
      mediaId,
      pipeline: 'default',
      previews: [
        {
          profile: 'thumb',
          sizeKey: '@thumb',
          format: 'webp',
          recipe: 'recipe-v1',
          sourceRevision: 'source-v1',
          generation: '0:0' as const,
        },
      ],
    };
    const results = await Promise.all(
      Array.from({ length: 20 }, () => fixture.tasks.add(request)),
    );
    const added = results.flatMap((result) =>
      result.status === 'added' ? [result.taskId] : [],
    );
    assert.equal(added.length, 1);
    assert.deepEqual(
      results.filter((result) => result.status !== 'added'),
      Array.from({ length: 19 }, () => ({
        status: 'in-flight',
        taskId: added[0],
        previews: request.previews,
      })),
    );
    assert.equal(
      await fixture.taskModel.countDocuments({ fileId: mediaId, active: true }),
      1,
    );
    assert.equal(
      await fixture.taskModel.countDocuments({ fileId: mediaId }),
      1,
    );
  } finally {
    await closeFixture(fixture);
  }
});

test('profile ensure refuses an ambiguous receipt from a corrupted active Mongo task', async () => {
  const fixture = await createFixture('strict_conflict');
  try {
    await fixture.taskModel.createIndexes();
    const mediaId = new mongoose.Types.ObjectId().toString();
    const file: MediaLike = {
      id: mediaId,
      original: {
        storageRef: { key: 'original.png' },
        sourceRevision: 'source-1',
        format: 'png',
        width: 64,
        height: 48,
      },
      previews: [],
    };
    const resizer = new FrameworkResizer({
      profiles: {
        thumb: { mode: 'inside', width: 30, formats: ['webp'] },
      },
      media: docMedia(new Map([[mediaId, file]])),
      storage,
      tasks: fixture.tasks,
    });
    assert.equal(
      (await resizer.ensure(mediaId, ['thumb'], { mode: 'queue' })).results[0]
        .status,
      'accepted',
    );
    const active = await fixture.taskModel
      .findOne({ fileId: mediaId })
      .lean()
      .orFail();
    const payload = (
      active.previews as unknown as Record<string, unknown>[]
    )[0];
    await fixture.taskModel.updateOne(
      { _id: active._id },
      { $push: { previews: { ...payload, profile: 'another-profile' } } },
    );
    const [result] = (
      await resizer.ensure(mediaId, ['thumb'], {
        mode: 'queue',
      })
    ).results;
    assert.equal(result.status, 'unconfirmed');
    if (result.status === 'unconfirmed') {
      assert.equal(result.reason, 'RESIZE_ENQUEUE_VARIANT_CONFLICT');
    }
    assert.equal(
      await fixture.taskModel.countDocuments({ fileId: mediaId }),
      1,
    );
  } finally {
    await closeFixture(fixture);
  }
});
