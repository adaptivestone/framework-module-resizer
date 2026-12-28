// The drivers on a replica set, for what one standalone server never shows. With a connection that
// acknowledges writes on the primary alone, a majority read trails the primary's own state. With a
// model that reads from secondaries, a read can miss the write before it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import type { NewTask } from '../../contracts/taskQueue.ts';
import { createResizer } from '../../index.ts';
import { memoryStorage, silentLogger } from '../../testHelpers/fakes.ts';
import { MongoMediaStore } from './media.ts';
import { resizeMediaSchemaFragment } from './mediaFragment.ts';
import { createResizeModels } from './models.ts';
import { MongoTaskQueue } from './taskQueue.ts';

let replicaSet: MongoMemoryReplSet;
let connection: mongoose.Connection;
let queue: MongoTaskQueue;
before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, ip: '127.0.0.1' },
  });
  connection = await mongoose
    .createConnection(replicaSet.getUri(), { w: 1 })
    .asPromise();
  const { ResizeTask } = createResizeModels(connection);
  await ResizeTask.createIndexes();
  queue = new MongoTaskQueue({ model: ResizeTask });
});
after(async () => {
  await connection?.close();
  await replicaSet?.stop();
});

const request = (): NewTask => ({
  mediaId: String(new mongoose.Types.ObjectId()),
  resizer: 'default',
  pipeline: 'default',
  queue: 'default',
  previews: [
    {
      sizeKey: '@thumb',
      profile: 'thumb',
      format: 'jpeg',
      recipe: 'recipe',
      sourceRevision: 'v1',
      generation: '0:0',
    },
  ],
});

test('a task that has just finished is neither active nor in flight', async () => {
  for (let i = 0; i < 20; i++) {
    const task = request();
    const first = await queue.add(task);
    const claimed = await queue.claim('default', 60_000);
    assert.ok(claimed);
    assert.equal(await queue.complete(claimed), true);
    assert.deepEqual(await queue.findActive(task), []);
    const second = await queue.add(task);
    assert.equal(second.status, 'added');
    assert.notEqual(second.taskId, first.status === 'added' && first.taskId);
    const next = await queue.claim('default', 60_000);
    assert.ok(next);
    await queue.complete(next);
  }
});

test('revoke reads the media from the primary when its schema prefers secondaries', async () => {
  // This set has no secondary, so a read that does not ask for the primary fails.
  const short = await mongoose
    .createConnection(replicaSet.getUri(), {
      serverSelectionTimeoutMS: 2000,
    })
    .asPromise();
  try {
    const model = short.model(
      'SecondaryMedia',
      new mongoose.Schema(resizeMediaSchemaFragment, {
        minimize: false,
        read: 'secondary',
      }),
    );
    const doc = await model.create({
      original: { sourceRevision: 'v1', storageRef: { key: 'original' } },
      previews: [
        {
          identity: 'default:default:@thumb:jpeg',
          resizer: 'default',
          pipeline: 'default',
          sizeKey: '@thumb',
          format: 'jpeg',
          contentType: 'image/jpeg',
          storageRef: { key: 'old' },
        },
      ],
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
  } finally {
    await short.close();
  }
});
