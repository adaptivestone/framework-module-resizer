import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import type { NewTask } from '../../contracts/taskQueue.ts';
import { canonicalizeVariants } from '../../images.ts';
import { resizeTaskFields, resizeTaskIndexes } from './schemas.ts';
import { MongoTaskQueue } from './taskQueue.ts';

let server: MongoMemoryServer;
let connection: mongoose.Connection;
let model: mongoose.Model<Record<string, unknown>>;
let queue: MongoTaskQueue;
before(async () => {
  server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose.createConnection(server.getUri()).asPromise();
  const schema = new mongoose.Schema(resizeTaskFields('File'), {
    minimize: false,
    timestamps: true,
  });
  for (const [keys, options] of resizeTaskIndexes) {
    schema.index(keys, options);
  }
  model = connection.model<Record<string, unknown>>('QueueDemand', schema);
  await model.init();
  queue = new MongoTaskQueue({ model });
});
beforeEach(async () => {
  await model.deleteMany({});
});
after(async () => {
  await connection?.close();
  await server?.stop();
});
const request = (width: number, mediaId: string): NewTask => ({
  resizer: 'default',
  queue: 'default',
  mediaId,
  pipeline: 'default',
  previews: [
    {
      sizeKey: `@p${width}`,
      format: 'webp',
      profile: `p${width}`,
      recipe: `r${width}`,
      sourceRevision: 'source-v2',
      generation: '1',
    },
  ],
});

test('0.6 Mongo: pending demand is unioned durably with the complete profile payload', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  await queue.add(request(100, id));
  const result = await queue.add(request(200, id));
  assert.equal(result.status, 'added');
  const task = await queue.claim('default', 1000);
  assert.ok(task);
  assert.deepEqual(
    canonicalizeVariants(task.previews),
    canonicalizeVariants([
      ...request(100, id).previews,
      ...request(200, id).previews,
    ]),
  );
  assert.equal(await model.countDocuments({ active: true }), 1);
});

test('0.6 Mongo: demand arriving during a claim survives its completion without another read', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  await queue.add(request(100, id));
  const first = await queue.claim('default', 1000);
  assert.ok(first);
  await queue.add(request(200, id));
  assert.equal(first.previews.length, 1);
  assert.equal(await queue.complete(first), true);
  const next = await queue.claim('default', 1000);
  assert.ok(next);
  assert.equal(next.previews.length, 2);
  assert.equal(next.attempts, 1);
  assert.equal(await queue.complete(next), true);
  assert.equal(await model.countDocuments({ active: true }), 0);
});

test('0.6 Mongo: completion winning against a demand merge creates a durable successor', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  await queue.add(request(100, id));
  const first = await queue.claim('default', 1000);
  assert.ok(first);
  const merging = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const delayed = new MongoTaskQueue({
    model: {
      schema: model.schema,
      findOne: (...args: Parameters<typeof model.findOne>) =>
        model.findOne(...args),
      create: (...args: Parameters<typeof model.create>) =>
        model.create(...args),
      async findOneAndUpdate(
        filter: object,
        update: Record<string, unknown>,
        options?: object,
      ) {
        if (update.$addToSet) {
          merging.resolve();
          await resume.promise;
        }
        return model.findOneAndUpdate(filter, update, options);
      },
    },
  });
  const added = delayed.add(request(200, id));
  await merging.promise;
  assert.equal(await queue.complete(first), true);
  resume.resolve();
  assert.equal((await added).status, 'added');
  const next = await queue.claim('default', 1000);
  assert.ok(next);
  assert.equal(next.previews[0].profile, 'p200');
});
