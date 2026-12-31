import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import type { NewTask } from '../../contracts/taskQueue.ts';
import { canonicalizeVariants } from '../../images.ts';
import type { MissingPreview } from '../../types.d.ts';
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

test('every answer about held demand is on a majority on a w:1 connection, and a duplicate writes nothing', async () => {
  const monitored = await mongoose
    .createConnection(server.getUri(), { monitorCommands: true, w: 1 })
    .asPromise();
  try {
    const writes: unknown[] = [];
    const reads: unknown[] = [];
    monitored.getClient().on('commandStarted', (event) => {
      if (event.commandName === 'find') {
        reads.push(event.command.readConcern?.level);
      }
      if (
        event.commandName === 'insert' ||
        event.commandName === 'findAndModify'
      ) {
        writes.push([event.commandName, event.command.writeConcern?.w]);
      }
    });
    const monitoredModel = monitored.model('QueueDemand', model.schema);
    const tasks = new MongoTaskQueue({ model: monitoredModel });
    const id = new mongoose.Types.ObjectId().toString();
    assert.equal((await tasks.add(request(100, id))).status, 'added');
    assert.equal((await tasks.add(request(200, id))).status, 'added');
    const stored = await model.findOne({ fileId: id }).lean();
    assert.equal((await tasks.add(request(100, id))).status, 'in-flight');
    assert.deepEqual(await model.findOne({ fileId: id }).lean(), stored);
    assert.deepEqual(writes, [
      ['insert', 'majority'],
      ['findAndModify', 'majority'],
    ]);
    // The gate is the primary's own state, which a majority read trails. That read only shows that
    // the demand of a duplicate is held for good: the third add asks both.
    assert.deepEqual(reads, [undefined, undefined, ...[undefined, 'majority']]);
  } finally {
    await monitored.close();
  }
});

// Pause only the return of a real primary read; every write and claim still runs in MongoDB.
function pauseNextRead() {
  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let first = true;
  const delayed = new MongoTaskQueue({
    model: {
      schema: model.schema,
      async findOne(...args: Parameters<typeof model.findOne>) {
        const pause = first;
        first = false;
        const row = await model.findOne(...args);
        if (pause) {
          read.resolve();
          await resume.promise;
        }
        return row;
      },
      findOneAndUpdate: model.findOneAndUpdate.bind(model),
      create: model.create.bind(model),
    },
  });
  return { delayed, read: read.promise, resume: resume.resolve };
}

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

test('Mongo: a delayed duplicate cannot create a third delivery after a new claim', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  await queue.add(request(100, id));
  const first = await queue.claim('default', 60000);
  assert.ok(first);
  const { delayed, read, resume } = pauseNextRead();
  const slow = delayed.add(request(200, id));
  await read;
  try {
    assert.equal((await queue.add(request(200, id))).status, 'added');
    assert.equal(await queue.complete(first), true);
    const second = await queue.claim('default', 60000);
    assert.ok(second);
    assert.equal(second.demandVersion, 1);
    assert.equal(second.previews.length, 2);
    resume();
    const duplicate = await slow;
    assert.equal(duplicate.status, 'in-flight');
    assert.equal(await queue.complete(second), true);
    assert.equal(await queue.claim('default', 60000), null);
    const row = await model.findById(first.taskId).lean();
    assert.ok(row);
    assert.equal(row.demandVersion, 1);
    assert.equal((row.previews as unknown[]).length, 2);
  } finally {
    resume();
    await slow;
  }
});

test('Mongo: overlapping concurrent additions retain each variant once, including legacy ids', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  const initial = await queue.add(request(100, id));
  assert.equal(initial.status, 'added');
  if (initial.status !== 'added') {
    assert.fail('initial task was not added');
  }
  // Rows written by 0.8.0 have an _id on every preview. Keep that stored field in place.
  await model.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(initial.taskId) },
    { $set: { 'previews.0._id': new mongoose.Types.ObjectId() } },
  );
  const combine = (...widths: number[]): NewTask => ({
    ...request(100, id),
    previews: widths.flatMap((width) => request(width, id).previews),
  });
  const { delayed, read, resume } = pauseNextRead();
  const slow = delayed.add(combine(100, 200, 300));
  await read;
  try {
    assert.equal((await queue.add(combine(300, 400))).status, 'added');
    // The overlapping row may also have been written by an older host schema.
    await model.collection.updateOne(
      {
        _id: new mongoose.Types.ObjectId(initial.taskId),
        'previews.profile': 'p300',
      },
      { $set: { 'previews.$._id': new mongoose.Types.ObjectId() } },
    );
    resume();
    assert.equal((await slow).status, 'added');
    const row = await model.collection.findOne({
      _id: new mongoose.Types.ObjectId(initial.taskId),
    });
    assert.ok(row);
    const previews = row.previews as (MissingPreview & { _id?: unknown })[];
    assert.deepEqual(
      canonicalizeVariants(previews),
      canonicalizeVariants(combine(100, 200, 300, 400).previews),
    );
    assert.equal(previews.length, 4);
    assert.ok(previews[0]._id);
    assert.ok(previews.find((v) => v.profile === 'p300')?._id);
    assert.ok(
      previews
        .filter((v) => v.profile === 'p200' || v.profile === 'p400')
        .every((v) => !('_id' in v)),
    );
    assert.equal(row.demandVersion, 2);
    assert.equal(
      (await queue.add(combine(100, 200, 300, 400))).status,
      'in-flight',
    );
    assert.equal(
      (await model.findById(initial.taskId).lean())?.demandVersion,
      2,
    );
  } finally {
    resume();
    await slow;
  }
});

test('Mongo: each canonical field participates in variant identity', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  const base = request(100, id);
  const variant = base.previews[0];
  const keys = [
    'profile',
    'sizeKey',
    'format',
    'recipe',
    'sourceRevision',
    'generation',
  ] as const;
  const variants = keys.map((key) => ({
    ...variant,
    [key]: `${variant[key]}-new`,
  }));
  assert.equal(
    (await queue.add({ ...base, previews: [variant, variant] })).status,
    'added',
  );
  assert.equal(
    (await queue.add({ ...base, previews: variants })).status,
    'added',
  );
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  assert.equal(task.demandVersion, 1);
  assert.deepEqual(
    canonicalizeVariants(task.previews),
    canonicalizeVariants([variant, ...variants]),
  );
  assert.equal(task.previews.length, 7);
});

test('Mongo: demand that joins a task gets every attempt, also when the worker died on each one before', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  await queue.add(request(100, id));
  for (const attempts of [1, 2]) {
    // A worker that dies at once: its lease ends and the task is claimed again.
    const claimed = await queue.claim('default', 1);
    assert.equal(claimed?.attempts, attempts);
    await sleep(5);
  }
  assert.equal((await queue.add(request(200, id))).status, 'added');
  const next = await queue.claim('default', 60000);
  assert.ok(next);
  assert.equal(next.previews.length, 2);
  assert.equal(next.attempts, 1);
});

test('Mongo: a task given back after new demand joined it has no attempt spent', async () => {
  const id = new mongoose.Types.ObjectId().toString();
  await queue.add(request(100, id));
  const held = await queue.claim('default', 60000);
  assert.ok(held);
  await queue.add(request(200, id));
  assert.equal(await queue.release(held), true);
  const next = await queue.claim('default', 60000);
  assert.ok(next);
  assert.equal(next.previews.length, 2);
  assert.equal(next.attempts, 1);
  assert.equal(await queue.release(held), false);
});
