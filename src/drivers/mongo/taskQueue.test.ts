import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  test,
} from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import type {
  ClaimedTask,
  LeasedTask,
  NewTask,
  TaskAddResult,
  TaskEventHandler,
} from '../../contracts/taskQueue.ts';
import {
  ResizeGenerateError,
  ResizeNoOriginalError,
  ResizeSetupError,
} from '../../errors.ts';
import ResizeTaskModel from '../../framework/ResizeTaskModel.ts';
import { canonicalizeVariants } from '../../images.ts';
import { Resizer, resetResizerForTests } from '../../resizer.ts';
import { consume } from '../../testHelpers/consume.ts';
import {
  docMedia,
  fakeMedia,
  recordingMetrics,
} from '../../testHelpers/fakes.ts';
import { makeImageConfig } from '../../testHelpers/resizeConfig.ts';
import { timingOf } from '../../timing.ts';
import type {
  MissingPreview,
  QueueTimingOptions,
  ResizeLogger,
} from '../../types.d.ts';
import { resizeTaskFields, resizeTaskIndexes } from './schemas.ts';
import { MongoTaskQueue } from './taskQueue.ts';

// Real MongoDB atomic semantics, using the same schema and indexes as framework hosts.
// Index preparation is explicitly the test fixture's host lifecycle.
let server: MongoMemoryServer;
let connection: mongoose.Connection;
let M: mongoose.Model<Record<string, unknown>>;
let tasks: MongoTaskQueue;
let logger: ResizeLogger;

before(async () => {
  server = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
  connection = await mongoose
    .createConnection(server.getUri(), {
      autoIndex: false,
    })
    .asPromise();
  const schema = new mongoose.Schema(ResizeTaskModel.modelSchema, {
    timestamps: true,
    minimize: false,
    autoIndex: false,
  });
  ResizeTaskModel.initHooks(schema);
  M = connection.model<Record<string, unknown>>('ResizeTask', schema);
  await M.createCollection();
  await M.createIndexes();
});

after(async () => {
  await connection.close();
  await server.stop();
});

const consumers = new Set<{ ctrl: AbortController; done: Promise<void> }>();
const openGates = new Set<() => void>();

// A handler gate that afterEach always opens, so a failing assertion fails the test instead of
// leaving its handler (and the afterEach that awaits the consumer) hanging.
function makeGate() {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = () => {
      openGates.delete(releaseGate);
      resolve();
    };
  });
  openGates.add(releaseGate);
  return { gate, releaseGate };
}

beforeEach(async () => {
  await M.deleteMany({});
  configureQueue();
});

afterEach(async () => {
  for (const consumer of consumers) {
    consumer.ctrl.abort();
  }
  for (const release of [...openGates]) {
    release();
  }
  await Promise.all([...consumers].map(({ done }) => done));
  resetResizerForTests();
});

const fakeStorage = {
  download: async () => Buffer.alloc(0),
  upload: async () => ({ key: 'k' }),
  publicUrl: () => '',
};

function configureQueue(
  getModel?: () => unknown,
  override: Partial<QueueTimingOptions> = {},
) {
  const errors: unknown[][] = [];
  logger = {
    info() {},
    warn() {},
    error(...args: unknown[]) {
      errors.push(args);
    },
  };
  tasks = new MongoTaskQueue({
    ...(getModel ? { getModel } : { model: M }),
    timing: {
      leaseMs: 300,
      idlePollMs: 20,
      maxAttempts: 3,
      retryBackoffMs: { base: 50, max: 200 },
      ...override,
    },
    logger,
  });
  return { errors };
}

const fid = () => new mongoose.Types.ObjectId().toString();

const queueVariant = (profile = 'thumb', format = 'jpeg'): MissingPreview => ({
  profile,
  sizeKey: `@${profile}`,
  format,
  recipe: `${profile}-v1`,
  sourceRevision: 'source-1',
  generation: '0:0',
});

function request(over: Partial<NewTask> = {}): NewTask {
  return {
    resizer: 'default',
    queue: 'default',
    mediaId: fid(),
    pipeline: 'default',
    previews: [queueVariant('thumb', 'jpeg')],
    ...over,
  };
}

// Add a task the queue must store, and return its task ID.
async function addedTaskId(task: NewTask): Promise<string> {
  const result = await tasks.add(task);
  assert.equal(result.status, 'added');
  return result.taskId;
}

// The task IDs of the adds that stored a task.
function addedIds(results: TaskAddResult[]): string[] {
  return results.flatMap((result) =>
    result.status === 'added' ? [result.taskId] : [],
  );
}

// A duplicate key on the gate index, shaped as the server reports it (the key order is the
// server's; the queue compares the key set).
function duplicateKey() {
  return Object.assign(new Error('E11000 duplicate key error'), {
    code: 11000,
    keyPattern: { pipeline: 1, queue: 1, resizer: 1, fileId: 1 },
  });
}

// A row written past the schema (so no defaults apply), as an older API or worker left it.
async function insertRaw(
  mediaId: string,
  row: Record<string, unknown>,
): Promise<string> {
  const { insertedId } = await M.collection.insertOne({
    fileId: new mongoose.Types.ObjectId(mediaId),
    resizer: 'default',
    queue: 'default',
    pipeline: 'default',
    previews: [],
    attempts: 1,
    availableAt: past(),
    ...row,
  });
  return String(insertedId);
}

interface Rec {
  completed: [LeasedTask, unknown?][];
  failed: [LeasedTask, unknown?][];
  dead: [LeasedTask, unknown?][];
  onEvent: TaskEventHandler;
}

function makeEvents(): Rec {
  const rec: Rec = {
    completed: [],
    failed: [],
    dead: [],
    onEvent: () => {},
  };
  rec.onEvent = (event, task, error) => {
    const row: [LeasedTask, unknown?] =
      error === undefined ? [task] : [task, error];
    if (event === 'completed') {
      rec.completed.push(row);
    } else if (event === 'failed') {
      rec.failed.push(row);
    } else {
      rec.dead.push(row);
    }
  };
  return rec;
}

function startConsumer(
  handle: (task: LeasedTask, opts: { signal: AbortSignal }) => Promise<void>,
  opts: { queue?: string; onEvent?: TaskEventHandler } = {},
) {
  const ctrl = new AbortController();
  const done = consume(tasks, {
    queue: opts.queue ?? 'default',
    signal: ctrl.signal,
    handle,
    onEvent: opts.onEvent,
    logger,
  });
  const consumer = { ctrl, done };
  consumers.add(consumer);
  void done.then(
    () => consumers.delete(consumer),
    () => consumers.delete(consumer),
  );
  return consumer;
}

async function consumeOne(
  handle: (task: LeasedTask, opts: { signal: AbortSignal }) => Promise<void>,
  rec: Rec = makeEvents(),
  queue = 'default',
) {
  const consumer = startConsumer(handle, {
    queue,
    onEvent: async (event, task, error) => {
      await rec.onEvent(event, task, error);
      consumer.ctrl.abort();
    },
  });
  const timeout = setTimeout(() => consumer.ctrl.abort(), 4000);
  try {
    await consumer.done;
  } finally {
    clearTimeout(timeout);
    consumer.ctrl.abort();
  }
  assert.equal(
    rec.completed.length + rec.failed.length + rec.dead.length,
    1,
    'one persisted task outcome should be reported',
  );
  return rec;
}

/** A task row as insert() returns it: the document's fields, with its ObjectId. */
type InsertedTask = Record<string, unknown> & { _id: mongoose.Types.ObjectId };

async function insert(
  over: Record<string, unknown> = {},
  createdAt?: Date,
): Promise<InsertedTask> {
  // Mongoose's CreateOptions type lists no `writeConcern`, though save() applies it.
  const majority: mongoose.CreateOptions & { writeConcern: { w: string } } = {
    writeConcern: { w: 'majority' },
  };
  const [doc] = await M.create(
    [
      {
        fileId: new mongoose.Types.ObjectId(),
        pipeline: 'default',
        previews: [queueVariant('thumb', 'jpeg')],
        status: 'pending',
        attempts: 0,
        ...over,
      },
    ],
    majority,
  );
  const row = doc as unknown as InsertedTask;
  if (createdAt) {
    // Bypass Mongoose timestamp management for deterministic oldest-first ordering.
    await M.collection.updateOne({ _id: row._id }, { $set: { createdAt } });
  }
  return row;
}

const past = () => new Date(Date.now() - 60_000);
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(
  pred: () => boolean | Promise<boolean>,
  tries = 400,
  delay = 10,
) {
  for (let i = 0; i < tries; i++) {
    if (await pred()) {
      return;
    }
    await sleep(delay);
  }
  throw new Error('waitFor timed out');
}

describe('MongoTaskQueue setup', () => {
  test('requires exactly one model source', () => {
    for (const options of [undefined, {}, { model: M, getModel: () => M }]) {
      assert.throws(
        () => new MongoTaskQueue(options as never),
        (error: unknown) =>
          error instanceof ResizeSetupError &&
          error.code === 'RESIZE_MONGO_MODEL_REQUIRED',
      );
    }
  });

  test('resolves the model lazily and verifies registration', async () => {
    let model: unknown;
    let reads = 0;
    const queue = new MongoTaskQueue({
      getModel: () => {
        reads += 1;
        return model;
      },
    });
    assert.equal(reads, 0);
    await assert.rejects(
      queue.verify(),
      (error: unknown) =>
        error instanceof ResizeSetupError &&
        error.code === 'RESIZE_MONGO_MODEL_MISSING',
    );
    model = M;
    await queue.verify();
    assert.equal(reads, 2);
  });

  test('reads lazy timing once through timingOf', () => {
    let reads = 0;
    const queue = new MongoTaskQueue({
      model: M,
      getTiming: () => {
        reads += 1;
        return { leaseMs: 123_000 };
      },
    });
    assert.equal(reads, 0);
    assert.equal(timingOf(queue, 'default').leaseMs, 123_000);
    assert.equal(timingOf(queue, 'default').maxAttempts, 5); // a default
    assert.equal(timingOf(queue, 'default').leaseMs, 123_000);
    assert.equal(reads, 1);
  });

  test('servesQueue: every name without a list, only the listed names with one', () => {
    const every = new MongoTaskQueue({ model: M });
    assert.equal(every.servesQueue('default'), true);
    assert.equal(every.servesQueue('bulk'), true);
    const listed = new MongoTaskQueue({
      model: M,
      queues: ['default', 'bulk'],
    });
    assert.equal(listed.servesQueue('default'), true);
    assert.equal(listed.servesQueue('bulk'), true);
    assert.equal(listed.servesQueue('other'), false);
  });

  test('getTiming(queue) asks the option for that name and falls back to timing', () => {
    const asked: string[] = [];
    const timing = { leaseMs: 90_000 };
    const queue = new MongoTaskQueue({
      model: M,
      timing,
      getTiming: (name) => {
        asked.push(name);
        return name === 'bulk' ? { leaseMs: 30_000 } : undefined;
      },
    });
    assert.deepEqual(queue.getTiming('bulk'), { leaseMs: 30_000 });
    assert.equal(queue.getTiming('default'), timing);
    assert.deepEqual(asked, ['bulk', 'default']);
    assert.equal(timingOf(queue, 'bulk').leaseMs, 30_000);
    assert.equal(timingOf(queue, 'default').leaseMs, 90_000);
    assert.deepEqual(new MongoTaskQueue({ model: M }).getTiming('default'), {});
  });

  test('missing models make queue operations harmless soft failures', async () => {
    const { errors } = configureQueue(() => null);
    const claimed: ClaimedTask = {
      ...request(),
      taskId: new mongoose.Types.ObjectId().toString(),
      token: 'token',
      attempts: 1,
    };
    assert.deepEqual(await tasks.add(request()), {
      status: 'unconfirmed',
      retryable: false,
      causeCode: 'RESIZE_MONGO_MODEL_MISSING',
    });
    assert.equal(await tasks.claim('default', 300), null);
    assert.equal(await tasks.renew(claimed, 300), false);
    assert.equal(await tasks.complete(claimed), false);
    assert.equal(await tasks.fail(claimed, 'dead', 'error'), false);
    assert.equal(await tasks.release(claimed), false);
    assert.deepEqual(await tasks.findActive(claimed), []);
    assert.equal(errors.length, 7);
  });

  test('verify rejects a model without the fields the queue writes (an ejected 0.2 model)', async () => {
    // Strict mode would silently drop these from every insert: each task would then read as
    // Resizer 'default' on queue 'default', and no task would hold the gate.
    const {
      resizer: _resizer,
      queue: _queue,
      availableAt: _availableAt,
      active: _active,
      cooldownUntil: _cooldownUntil,
      ...oldFields
    } = resizeTaskFields('File');
    const Old =
      connection.models.OldResizeTask ??
      connection.model(
        'OldResizeTask',
        new mongoose.Schema(oldFields, { timestamps: true, autoIndex: false }),
      );
    const queue = new MongoTaskQueue({ model: Old });
    await assert.rejects(
      queue.verify(),
      (error: unknown) =>
        error instanceof ResizeSetupError &&
        error.code === 'RESIZE_MONGO_MODEL_OUTDATED' &&
        /no resizer, queue, availableAt, active, cooldownUntil field/.test(
          error.message,
        ) &&
        /delete src\/models\/ResizeTask\.ts and re-run npx --no -- resize-scaffold/.test(
          error.message,
        ) &&
        !/--eject/.test(error.message) &&
        /resizeTaskFields\(\)/.test(error.message) &&
        // --force would also overwrite the host's own resizer.ts and config file.
        !/--force/.test(error.message),
    );
  });

  test('verify rejects a model ejected before tasks carried availableAt', async () => {
    // Without the path, strict mode drops every due time: retries would skip their backoff.
    const { availableAt: _availableAt, ...fields } = resizeTaskFields('File');
    const Old =
      connection.models.ResizeTaskWithoutDueTime ??
      connection.model(
        'ResizeTaskWithoutDueTime',
        new mongoose.Schema(fields, { timestamps: true, autoIndex: false }),
      );
    await assert.rejects(
      new MongoTaskQueue({ model: Old }).verify(),
      (error: unknown) =>
        error instanceof ResizeSetupError &&
        error.code === 'RESIZE_MONGO_MODEL_OUTDATED' &&
        /has no availableAt field/.test(error.message),
    );
  });

  test('verify rejects a model without active or cooldownUntil, naming the field', async () => {
    // Without active every add would succeed: the gate is off. Without cooldownUntil a dead
    // task would give up the gate at once, whatever its cooldown.
    const { active: _active, ...withoutActive } = resizeTaskFields('File');
    const { cooldownUntil: _cooldownUntil, ...withoutCooldown } =
      resizeTaskFields('File');
    for (const [field, fields] of [
      ['active', withoutActive],
      ['cooldownUntil', withoutCooldown],
    ] as const) {
      const name = `ResizeTaskWithout_${field}`;
      const Old =
        connection.models[name] ??
        connection.model(
          name,
          new mongoose.Schema(fields, { timestamps: true, autoIndex: false }),
        );
      await assert.rejects(
        new MongoTaskQueue({ model: Old }).verify(),
        (error: unknown) =>
          error instanceof ResizeSetupError &&
          error.code === 'RESIZE_MONGO_MODEL_OUTDATED' &&
          error.message.includes(`has no ${field} field`),
      );
    }
  });

  test('a model without active fails at first use, verify() or not: adds are unconfirmed, logged once, and store nothing', async () => {
    // An ejected model from before the gate: a strict schema would drop `active` from every
    // insert, so every add would store a task and the gate would be off.
    const { active: _active, ...fields } = resizeTaskFields('File');
    const Ejected =
      connection.models.EjectedWithoutActive ??
      connection.model(
        'EjectedWithoutActive',
        new mongoose.Schema(fields, { timestamps: true, autoIndex: false }),
      );
    const { errors } = configureQueue(() => Ejected);
    const mediaId = fid();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => tasks.add(request({ mediaId }))),
    );
    const outdatedResult = {
      status: 'unconfirmed',
      retryable: false,
      causeCode: 'RESIZE_MONGO_MODEL_OUTDATED',
    };
    assert.deepEqual(
      results,
      Array.from({ length: 20 }, () => outdatedResult),
    );
    assert.equal(await Ejected.countDocuments({}), 0);
    // One line for the model, not one per add.
    assert.equal(errors.length, 1);
    const [[message, error]] = errors;
    assert.match(
      String(message),
      /outdated \(logged once\) — every add is unconfirmed until the model is fixed/,
    );
    assert.equal(
      (error as { code?: unknown }).code,
      'RESIZE_MONGO_MODEL_OUTDATED',
    );
    assert.deepEqual(await tasks.add(request({ mediaId })), outdatedResult);
    assert.equal(errors.length, 1, 'still logged once');
    // Every other method rejects with it.
    const outdated = (error: unknown) =>
      error instanceof ResizeSetupError &&
      error.code === 'RESIZE_MONGO_MODEL_OUTDATED' &&
      error.message.includes('has no active field');
    const claimed: ClaimedTask = {
      ...request({ mediaId }),
      taskId: new mongoose.Types.ObjectId().toString(),
      token: 'token',
      attempts: 1,
    };
    await assert.rejects(tasks.claim('default', 300), outdated);
    await assert.rejects(tasks.complete(claimed), outdated);
    await assert.rejects(tasks.fail(claimed, 'dead', 'x'), outdated);
    await assert.rejects(tasks.findActive(claimed), outdated);
  });

  test('20 lazy profile requests report unconfirmed and log the outdated model once', async () => {
    const { cooldownUntil: _cooldownUntil, ...fields } =
      resizeTaskFields('File');
    const Ejected =
      connection.models.EjectedWithoutCooldown ??
      connection.model(
        'EjectedWithoutCooldown',
        new mongoose.Schema(fields, { timestamps: true, autoIndex: false }),
      );
    const { errors } = configureQueue(() => Ejected);
    const resizer = new Resizer({
      profiles: {
        thumb: { mode: 'inside', width: 10, formats: ['webp'] },
      },
      storage: fakeStorage,
      config: makeImageConfig(),
      tasks,
      media: fakeMedia(),
      logger,
    });
    const media = {
      id: fid(),
      original: { storageRef: { key: 'o' }, sourceRevision: 'source-1' },
      previews: [],
      resizeGenerations: {},
    };
    for (let i = 0; i < 20; i++) {
      const { results: demand } = await resizer.readAndQueue(media, ['thumb']);
      assert.equal(demand[0].status, 'unconfirmed');
    }
    assert.equal(await Ejected.countDocuments({}), 0);
    assert.deepEqual(
      errors.map(([message]) =>
        /the ResizeTask model is outdated/.test(String(message))
          ? 'queue'
          : /did not confirm the task/.test(String(message))
            ? 'read path'
            : String(message),
      ),
      ['queue'],
    );
  });

  test('the schema of a model is checked once, at its first use', async () => {
    const asked: string[] = [];
    const stored = { _id: new mongoose.Types.ObjectId() };
    const model = {
      schema: {
        path: (path: string) => {
          asked.push(path);
          return {};
        },
      },
      findOne: async () => null,
      create: async () => [stored],
    };
    configureQueue(() => model);
    assert.equal((await tasks.add(request())).status, 'added');
    const checked = asked.length;
    assert.ok(checked > 0, 'the first add checks the schema');
    assert.equal((await tasks.add(request())).status, 'added');
    await new MongoTaskQueue({ model }).verify();
    assert.equal(asked.length, checked, 'later uses reuse the result');
  });

  test('verify accepts the package model with its indexes, and a model-shaped object without a schema or collection', async () => {
    await tasks.verify();
    const schemaless = new MongoTaskQueue({
      model: { findOneAndUpdate: async () => null },
    });
    await schemaless.verify();
  });

  /** The package's ResizeTask schema on its own collection, with only `indexes` created. */
  async function modelWith(
    name: string,
    indexes: [Record<string, 1>, Record<string, unknown>][],
    create = true,
  ) {
    const model =
      connection.models[name] ??
      connection.model(
        name,
        new mongoose.Schema(resizeTaskFields('File'), {
          timestamps: true,
          minimize: false,
          autoIndex: false,
        }),
      );
    // Mongoose's own init (it creates the collection) has run before the drop below.
    await model.init();
    await model.collection.drop().catch(() => {});
    if (create) {
      await model.createCollection();
    }
    for (const [keys, options] of indexes) {
      await model.collection.createIndex(keys, options);
    }
    return model;
  }

  const gateKeys = { resizer: 1, fileId: 1, pipeline: 1, queue: 1 } as const;

  /** verify() rejects with RESIZE_MONGO_INDEX_MISSING, its message matching `why`. */
  async function rejectsIndexMissing(model: unknown, why: RegExp) {
    await assert.rejects(
      new MongoTaskQueue({ model }).verify(),
      (error: unknown) =>
        error instanceof ResizeSetupError &&
        error.code === 'RESIZE_MONGO_INDEX_MISSING' &&
        why.test(error.message) &&
        error.message.includes(
          '{ resizer: 1, fileId: 1, pipeline: 1, queue: 1 } with { unique: true, partialFilterExpression: { active: true } }',
        ) &&
        /create it through your migration process; the module never creates indexes/.test(
          error.message,
        ),
    );
  }

  test('verify rejects a collection without the gate index, and creates none', async () => {
    // Every other package index, none of them the gate.
    const model = await modelWith(
      'ResizeTaskWithoutGate',
      resizeTaskIndexes
        .filter(([, options]) => options?.unique !== true)
        .map(([keys, options]) => [keys as Record<string, 1>, options ?? {}]),
    );
    const before = (await model.collection.indexes()).length;
    await rejectsIndexMissing(
      model,
      new RegExp(
        `collection '${model.collection.collectionName}' has no gate index`,
      ),
    );
    assert.equal((await model.collection.indexes()).length, before);
  });

  test('verify rejects a gate index that is not unique or not partial on active rows', async () => {
    for (const [name, options] of [
      ['ResizeTaskGateNotPartial', { unique: true }],
      [
        'ResizeTaskGateNotUnique',
        { partialFilterExpression: { active: true } },
      ],
      [
        'ResizeTaskGateOtherFilter',
        { unique: true, partialFilterExpression: { status: 'pending' } },
      ],
    ] as const) {
      const model = await modelWith(name, [[gateKeys, options]]);
      await rejectsIndexMissing(
        model,
        /is not unique or not partial on \{ active: true \}/,
      );
    }
  });

  test('verify rejects the gate index of a build before the gate included the queue', async () => {
    const model = await modelWith('ResizeTaskGateWithoutQueue', [
      [
        { resizer: 1, fileId: 1, pipeline: 1 },
        { unique: true, partialFilterExpression: { active: true } },
      ],
    ]);
    await rejectsIndexMissing(model, /has no gate index/);
  });

  test('verify rejects a collection that does not exist yet', async () => {
    const model = await modelWith('ResizeTaskNotCreated', [], false);
    await rejectsIndexMissing(model, /does not exist yet/);
  });

  test('verify accepts the partial filter spelt { active: { $eq: true } }', async () => {
    const model = await modelWith('ResizeTaskGateEq', [
      [
        gateKeys,
        { unique: true, partialFilterExpression: { active: { $eq: true } } },
      ],
    ]);
    await new MongoTaskQueue({ model }).verify();
    const plain = await modelWith('ResizeTaskGatePlain', [
      [gateKeys, { unique: true, partialFilterExpression: { active: true } }],
    ]);
    await new MongoTaskQueue({ model: plain }).verify();
  });

  test('verify accepts the gate index with its keys in another order', async () => {
    const model = await modelWith('ResizeTaskGateReordered', [
      [
        { queue: 1, pipeline: 1, fileId: 1, resizer: 1 },
        { unique: true, partialFilterExpression: { active: true } },
      ],
    ]);
    await new MongoTaskQueue({ model }).verify();
  });

  /** The package's ResizeTask schema with its indexes declared, `autoIndex` as given. */
  function declaredSchema(autoIndex: boolean) {
    const schema = new mongoose.Schema(resizeTaskFields('File'), {
      timestamps: true,
      minimize: false,
      autoIndex,
    });
    for (const [keys, options] of resizeTaskIndexes) {
      schema.index(keys, options);
    }
    return schema;
  }

  test("with Mongoose's autoIndex on, verify right after the model is compiled waits for the index build (a fresh database)", async () => {
    for (let i = 0; i < 5; i++) {
      // A fresh database per round, as on the first boot of a new environment.
      const fresh = await mongoose
        .createConnection(server.getUri(), {
          dbName: `resize_autoindex_${process.pid}_${i}`,
        })
        .asPromise();
      try {
        const model = fresh.model('ResizeTask', declaredSchema(true));
        await new MongoTaskQueue({ model }).verify();
      } finally {
        await fresh.close();
      }
    }
  });

  test('with autoIndex off and the indexes only declared, verify rejects and builds nothing', async () => {
    const off = await mongoose
      .createConnection(server.getUri(), {
        dbName: `resize_autoindex_off_${process.pid}`,
      })
      .asPromise();
    try {
      const model = off.model('ResizeTask', declaredSchema(false));
      await rejectsIndexMissing(model, /has no gate index|does not exist yet/);
      const indexes = await model.collection.indexes().catch(() => []);
      assert.equal(indexes.length <= 1, true, 'only _id, or no collection');
    } finally {
      await off.close();
    }
  });

  test('verify waits for a connection that is still opening', async () => {
    const opening = mongoose.createConnection(server.getUri(), {
      dbName: `resize_opening_${process.pid}`,
    });
    try {
      assert.equal(opening.readyState, 2);
      const model = opening.model('ResizeTask', declaredSchema(true));
      await new MongoTaskQueue({ model }).verify();
    } finally {
      await opening.close();
    }
  });

  test('verify rejects with RESIZE_MONGO_NOT_CONNECTED when the connection fails to open, naming the driver error', async () => {
    // Nothing listens on port 1; the driver gives up after its server selection timeout.
    const failing = mongoose.createConnection('mongodb://127.0.0.1:1/resize', {
      serverSelectionTimeoutMS: 200,
    });
    const started = Date.now();
    try {
      await assert.rejects(
        new MongoTaskQueue({
          model: failing.model('ResizeTask', declaredSchema(false)),
        }).verify(),
        (error: unknown) =>
          error instanceof ResizeSetupError &&
          error.code === 'RESIZE_MONGO_NOT_CONNECTED' &&
          /failed to open \(MongooseServerSelectionError: /.test(
            error.message,
          ) &&
          !/readyState/.test(error.message) &&
          error.cause !== undefined,
      );
      assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
    } finally {
      await failing.close().catch(() => {});
    }
  });

  test('verify rejects at once with RESIZE_MONGO_NOT_CONNECTED on a connection that is not open', async () => {
    const notConnected = (error: unknown) =>
      error instanceof ResizeSetupError &&
      error.code === 'RESIZE_MONGO_NOT_CONNECTED' &&
      /is not open/.test(error.message) &&
      /call verify\(\) after the connection has opened \(after Server\.init\(\) in a framework host\)/.test(
        error.message,
      );
    // Never opened.
    const never = mongoose.createConnection();
    const started = Date.now();
    await assert.rejects(
      new MongoTaskQueue({
        model: never.model('ResizeTask', declaredSchema(false)),
      }).verify(),
      notConnected,
    );
    // Opened, then closed.
    const closed = await mongoose
      .createConnection(server.getUri(), {
        dbName: `resize_closed_${process.pid}`,
      })
      .asPromise();
    const model = closed.model('ResizeTask', declaredSchema(false));
    await closed.close();
    await assert.rejects(new MongoTaskQueue({ model }).verify(), notConnected);
    // Not after Mongoose's 10 s buffer timeout.
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  });

  describe('the gate index check of the first added task', () => {
    const goodIndexes = [
      { name: '_id_', key: { _id: 1 } },
      {
        name: 'gate',
        key: gateKeys,
        unique: true,
        partialFilterExpression: { active: true },
      },
    ];

    // Lets a check that add() did not wait for run to its end.
    const settled = async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };

    /**
     * A model whose every add stores a task (a new model, so nothing has checked it yet); `indexes`
     * answers the check, and `listed` records what each call asked.
     */
    function checkedModel(
      indexes: () => Promise<unknown> = async () => goodIndexes,
      over: Record<string, unknown> = {},
    ) {
      const listed: unknown[] = [];
      const model = {
        findOne: async () => null,
        create: async () => [{ _id: new mongoose.Types.ObjectId() }],
        collection: {
          collectionName: 'resizetasks',
          indexes: (options: unknown) => {
            listed.push(options);
            return indexes();
          },
        },
        ...over,
      };
      return { model, listed };
    }

    // A short buffer timeout (Mongoose reads it, its types do not list it): a listing that follows
    // the close is buffered, then rejected, instead of holding the test for 10 s.
    const closingConnection = (name: string) =>
      mongoose
        .createConnection(server.getUri(), {
          dbName: `resize_check_${name}_${process.pid}`,
          autoIndex: false,
          bufferTimeoutMS: 50,
        } as mongoose.ConnectOptions)
        .asPromise();

    test('the first add calls the index check without waiting for it', async () => {
      const { model, listed } = checkedModel(() => new Promise(() => {}));
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.deepEqual(listed, [{ readPreference: 'primary' }]);
      assert.equal(errors.length, 0);
    });

    test('the index check runs once per model across many adds', async () => {
      const { model, listed } = checkedModel();
      const { errors } = configureQueue(() => model);
      await Promise.all(Array.from({ length: 20 }, () => tasks.add(request())));
      await settled();
      assert.equal((await tasks.add(request())).status, 'added');
      // Another queue on the same model: the set is module-level, like loggedSchemaErrors.
      const second = new MongoTaskQueue({ model, logger });
      assert.equal((await second.add(request())).status, 'added');
      await settled();
      assert.equal(listed.length, 1);
      assert.equal(errors.length, 0);
    });

    test('a missing gate index logs one error, and the add still succeeds', async () => {
      const { model, listed } = checkedModel(async () => [
        { name: '_id_', key: { _id: 1 } },
      ]);
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(errors.length, 1);
      assert.match(
        String(errors[0][0]),
        /has no gate index.* — until it exists, concurrent adds can each store a duplicate active task \(code RESIZE_MONGO_INDEX_MISSING, logged once\)$/,
      );
      // The line alone: passed after it, the error would be printed again by a logger that appends
      // an error's message and stack, as the framework's does.
      assert.equal(errors[0].length, 1);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(errors.length, 1, 'logged once');
      assert.equal(listed.length, 1);
    });

    test('a failed Mongoose index build follows the line as its own error', async () => {
      const build = new Error(
        'E11000 duplicate key error collection: resizetasks',
      );
      const { model } = checkedModel(async () => [], {
        init: async () => {
          throw build;
        },
      });
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(errors.length, 1);
      assert.match(
        String(errors[0][0]),
        /has no gate index.* \(code RESIZE_MONGO_INDEX_MISSING, logged once\)$/,
      );
      assert.equal(errors[0].length, 2);
      assert.equal(errors[0][1], build);
    });

    test('an index on the gate keys of another shape logs what that shape costs', async () => {
      const concurrent =
        'concurrent adds can each store a duplicate active task';
      const noneQueued =
        'every add after a completed task is in flight with no id and nothing is queued';
      const notGuaranteed =
        'one active task per media, pipeline and queue is not guaranteed';
      const active = { partialFilterExpression: { active: true } };
      const pending = { partialFilterExpression: { status: 'pending' } };
      for (const [cost, ...shapes] of [
        [noneQueued, { unique: true }],
        // Whatever else sits on those keys, a unique index over every row is what collides.
        [noneQueued, {}, { unique: true }],
        [noneQueued, { unique: true, ...pending }, { unique: true }],
        [concurrent, active],
        [concurrent, {}],
        [notGuaranteed, { unique: true, ...pending }],
        [notGuaranteed, {}, { unique: true, ...pending }],
      ] as [string, ...object[]][]) {
        const { model } = checkedModel(async () =>
          shapes.map((shape, i) => ({
            name: `gate${i}`,
            key: gateKeys,
            ...shape,
          })),
        );
        const { errors } = configureQueue(() => model);
        assert.equal((await tasks.add(request())).status, 'added');
        await settled();
        assert.equal(errors.length, 1, cost);
        assert.ok(
          String(errors[0][0]).endsWith(
            ` — until it exists, ${cost} (code RESIZE_MONGO_INDEX_MISSING, logged once)`,
          ),
          String(errors[0][0]),
        );
        assert.match(String(errors[0][0]), /is not unique or not partial/);
      }
    });

    test('verify rejects with the plain message: the cost belongs to the logged line', async () => {
      for (const indexes of [
        [],
        [{ name: 'gate', key: gateKeys, unique: true }],
      ]) {
        const { model } = checkedModel(async () => indexes);
        await assert.rejects(
          new MongoTaskQueue({ model }).verify(),
          (error: unknown) =>
            error instanceof ResizeSetupError &&
            error.message.endsWith('the module never creates indexes'),
        );
      }
    });

    test('a collection-missing answer counts as unknown: nothing is logged, and the next add checks again', async () => {
      let asked = 0;
      const { model, listed } = checkedModel(async () => {
        asked += 1;
        if (asked === 1) {
          throw Object.assign(new Error('ns does not exist'), { code: 26 });
        }
        return goodIndexes;
      });
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(errors.length, 0);
      assert.equal(listed.length, 2, 'asked again, then settled');
    });

    test('verify still calls a collection-missing answer missing', async () => {
      const { model } = checkedModel(async () => {
        throw Object.assign(new Error('ns does not exist'), { code: 26 });
      });
      await assert.rejects(
        new MongoTaskQueue({ model }).verify(),
        (error: unknown) =>
          error instanceof ResizeSetupError &&
          error.code === 'RESIZE_MONGO_INDEX_MISSING' &&
          /does not exist yet/.test(error.message),
      );
    });

    test('any other failure of the check logs nothing, and the next add checks again', async () => {
      let asked = 0;
      const { model, listed } = checkedModel(async () => {
        asked += 1;
        if (asked === 1) {
          throw new Error('not authorized to list indexes');
        }
        return goodIndexes;
      });
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(errors.length, 0);
      assert.equal(listed.length, 2);
    });

    test('a closed connection during the check logs nothing and throws nothing', async () => {
      // Closed before the check lists anything: the check stops at the connection.
      const closed = checkedModel(async () => goodIndexes, {
        db: { readyState: 0 },
      });
      const { errors } = configureQueue(() => closed.model);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.deepEqual(closed.listed, []);
      // A connection closed under the listing: the next add checks again.
      const under = checkedModel(async () => {
        throw Object.assign(new Error('client was closed'), {
          name: 'MongoNotConnectedError',
        });
      });
      const again = configureQueue(() => under.model);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(under.listed.length, 2);
      assert.deepEqual(errors, []);
      assert.deepEqual(again.errors, []);
    });

    test('a real connection that closes while the check lists the indexes', async () => {
      const closing = await closingConnection('closing');
      try {
        const model = closing.model('ResizeTask', declaredSchema(false));
        await model.init();
        await model.createCollection();
        const list = model.collection.indexes.bind(model.collection);
        let listing: Promise<unknown> | undefined;
        model.collection.indexes = ((options: never) => {
          listing = closing.close().then(() => list(options));
          return listing;
        }) as typeof model.collection.indexes;
        const { errors } = configureQueue(() => model);
        assert.equal((await tasks.add(request())).status, 'added');
        await waitFor(() => listing !== undefined);
        await assert.rejects(listing as Promise<unknown>);
        await settled();
        assert.equal(errors.length, 0);
      } finally {
        await closing.close();
      }
    });

    test('a real connection closed right after the add logs nothing', async () => {
      const closing = await closingConnection('closed');
      try {
        const model = closing.model('ResizeTask', declaredSchema(false));
        await model.init();
        await model.createCollection();
        const { errors } = configureQueue(() => model);
        assert.equal((await tasks.add(request())).status, 'added');
        await closing.close();
        await sleep(100);
        assert.equal(errors.length, 0);
      } finally {
        await closing.close();
      }
    });

    test('a successful verify() skips the check; a failed one does not', async () => {
      const { model, listed } = checkedModel();
      const { errors } = configureQueue(() => model);
      await tasks.verify();
      assert.equal(listed.length, 1);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(listed.length, 1);
      assert.equal(errors.length, 0);

      const missing = checkedModel(async () => []);
      const logged = configureQueue(() => missing.model);
      await assert.rejects(tasks.verify());
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(missing.listed.length, 2);
      assert.equal(logged.errors.length, 1);
    });

    test('a model without collection.indexes is skipped', async () => {
      for (const model of [
        {
          findOne: async () => null,
          create: async () => [{ _id: new mongoose.Types.ObjectId() }],
        },
        {
          findOne: async () => null,
          create: async () => [{ _id: new mongoose.Types.ObjectId() }],
          collection: {},
        },
      ]) {
        const { errors } = configureQueue(() => model);
        assert.equal((await tasks.add(request())).status, 'added');
        await settled();
        await tasks.verify();
        assert.equal(errors.length, 0);
      }
    });

    test('an in-flight result never starts the check', async () => {
      const waiting = {
        _id: new mongoose.Types.ObjectId(),
        status: 'pending',
        previews: request().previews,
      };
      const { model, listed } = checkedModel(async () => [], {
        findOne: async () => waiting,
        findOneAndUpdate: async () => waiting,
      });
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'in-flight');
      await settled();
      assert.deepEqual(listed, []);
      assert.equal(errors.length, 0);
    });

    test('a hostile model cannot change the add result or reject in the background', async () => {
      const boom = () => {
        throw new Error('hostile');
      };
      const models = [
        // A getter that throws where add() looks for the check.
        Object.defineProperty(checkedModel().model, 'collection', {
          get: boom,
        }),
        // An `indexes` that throws instead of rejecting.
        checkedModel(boom).model,
        // A rejection that throws on every read of it.
        checkedModel(
          () =>
            Promise.reject(
              new Proxy(
                {},
                {
                  get: boom,
                  getPrototypeOf: boom,
                  has: boom,
                  getOwnPropertyDescriptor: boom,
                },
              ),
            ) as Promise<unknown>,
        ).model,
      ];
      for (const model of models) {
        const { errors } = configureQueue(() => model);
        assert.equal((await tasks.add(request())).status, 'added');
        await settled();
        assert.equal(errors.length, 0);
      }
    });

    test('a logger that throws at the missing-index line falls back to the console', async (t) => {
      const fallback = t.mock.method(console, 'error', () => {});
      const { model } = checkedModel(async () => []);
      tasks = new MongoTaskQueue({
        model,
        logger: {
          info() {},
          warn() {},
          error() {
            throw new Error('log sink down');
          },
        },
      });
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(fallback.mock.calls.length, 1);
      assert.match(
        String(fallback.mock.calls[0].arguments[0]),
        /concurrent adds can each store a duplicate active task/,
      );
    });

    test('a real collection without the gate index logs one error after the first added task', async () => {
      const model = await modelWith('ResizeTaskCheckedNoGate', []);
      const before = await model.collection.indexes();
      const { errors } = configureQueue(() => model);
      const mediaId = fid();
      const first = await tasks.add(request({ mediaId }));
      assert.equal(first.status, 'added');
      await waitFor(() => errors.length > 0);
      assert.equal(errors.length, 1);
      assert.match(
        String(errors[0][0]),
        /has no gate index.* — until it exists, concurrent adds can each store a duplicate active task \(code RESIZE_MONGO_INDEX_MISSING, logged once\)$/,
      );
      // The check creates nothing, and without the index a later read still finds the active row.
      assert.deepEqual(await model.collection.indexes(), before);
      assert.deepEqual(await tasks.add(request({ mediaId })), {
        status: 'in-flight',
        taskId: first.status === 'added' ? first.taskId : '',
        previews: request().previews,
      });
      // What the line says: adds that read before each other's insert each store a task.
      const concurrentId = fid();
      await Promise.all(
        Array.from({ length: 20 }, () =>
          tasks.add(request({ mediaId: concurrentId })),
        ),
      );
      assert.ok(
        (await model.countDocuments({ fileId: concurrentId, active: true })) >
          1,
      );
      await sleep(30);
      assert.equal(errors.length, 1, 'logged once');
    });

    test('a real unique index without the partial filter logs that nothing queues, and nothing does', async () => {
      const model = await modelWith('ResizeTaskCheckedNoFilter', [
        [gateKeys, { unique: true }],
      ]);
      const { errors } = configureQueue(() => model);
      const mediaId = fid();
      assert.equal((await tasks.add(request({ mediaId }))).status, 'added');
      await waitFor(() => errors.length > 0);
      assert.equal(errors.length, 1);
      assert.match(
        String(errors[0][0]),
        / — until it exists, every add after a completed task is in flight with no id and nothing is queued \(code RESIZE_MONGO_INDEX_MISSING, logged once\)$/,
      );
      // What the line says: no duplicate, and after the task completes nothing is stored again.
      const claimed = await tasks.claim('default', 300);
      assert.ok(claimed);
      assert.equal(await tasks.complete(claimed), true);
      assert.deepEqual(await tasks.add(request({ mediaId })), {
        status: 'unconfirmed',
      });
      assert.equal(await model.countDocuments({ fileId: mediaId }), 1);
      assert.equal(errors.length, 1, 'logged once');
    });

    test('a real collection dropped under the check is unknown, and the next add checks again', async () => {
      const model = await modelWith('ResizeTaskCheckedDropped', []);
      const list = model.collection.indexes.bind(model.collection);
      let listing: Promise<unknown> | undefined;
      model.collection.indexes = ((options: never) => {
        listing = model.collection.drop().then(() => list(options));
        return listing;
      }) as typeof model.collection.indexes;
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'added');
      await waitFor(() => listing !== undefined);
      await assert.rejects(listing as Promise<unknown>, { code: 26 });
      await settled();
      assert.equal(errors.length, 0);
      // The next add creates the collection again, with no gate index, and this time that is true.
      model.collection.indexes = list;
      assert.equal((await tasks.add(request())).status, 'added');
      await waitFor(() => errors.length > 0);
      assert.match(String(errors[0][0]), /has no gate index/);
    });

    test('a real collection with the gate index logs nothing', async (t) => {
      const model = await modelWith(
        'ResizeTaskCheckedWithGate',
        resizeTaskIndexes.map(([keys, options]) => [
          keys as Record<string, 1>,
          options ?? {},
        ]),
      );
      const listing = t.mock.method(model.collection, 'indexes');
      const { errors } = configureQueue(() => model);
      assert.equal((await tasks.add(request())).status, 'added');
      await waitFor(() => listing.mock.calls.length > 0);
      await listing.mock.calls[0].result;
      await settled();
      assert.equal(errors.length, 0);
      assert.equal((await tasks.add(request())).status, 'added');
      await settled();
      assert.equal(listing.mock.calls.length, 1);
    });

    test("with Mongoose's autoIndex on, the first add on a fresh database raises no false alarm", async () => {
      for (let i = 0; i < 5; i++) {
        // The add can land while Mongoose still builds the declared indexes.
        const fresh = await mongoose
          .createConnection(server.getUri(), {
            dbName: `resize_check_autoindex_${process.pid}_${i}`,
          })
          .asPromise();
        try {
          const model = fresh.model('ResizeTask', declaredSchema(true));
          const { errors } = configureQueue(() => model);
          assert.equal((await tasks.add(request())).status, 'added');
          await model.init();
          await sleep(30);
          assert.deepEqual(errors, []);
        } finally {
          await fresh.close();
        }
      }
    });
  });
});

describe('MongoTaskQueue.add', () => {
  test('maps mediaId to fileId, stores the active task with pipeline and previews, returns the taskId', async () => {
    const payload = request({ pipeline: 'photo' });
    const before = Date.now();
    const taskId = await addedTaskId(payload);
    assert.ok(taskId);
    const doc = await M.findById(taskId).lean();
    assert.ok(doc, 'added task doc should exist');
    assert.equal(String(doc.fileId), payload.mediaId);
    assert.equal(doc.pipeline, 'photo');
    assert.equal(doc.status, 'pending');
    assert.equal(doc.attempts, 0);
    assert.equal((doc.previews as unknown[]).length, 1);
    assert.equal(doc.active, true);
    assert.equal(doc.cooldownUntil, undefined);
    assert.equal('requestKey' in doc, false);
    // Due at once.
    const availableAt = (doc.availableAt as Date).getTime();
    assert.ok(availableAt >= before && availableAt <= Date.now());
    assert.equal(doc.leaseExpiresAt, undefined);
  });

  for (const { name, preview, errorPath } of [
    {
      name: 'empty size key',
      preview: { ...queueVariant(), sizeKey: '' },
      errorPath: 'previews.0.sizeKey',
    },
    {
      name: 'empty format id',
      preview: { ...queueVariant(), format: '' },
      errorPath: 'previews.0.format',
    },
  ]) {
    test(
      'rejects an invalid queued variant (' +
        name +
        ') without persisting a task',
      async () => {
        const { errors } = configureQueue();
        const result = await tasks.add(
          request({
            // Exercise validation for JavaScript callers and host hooks.
            previews: [preview],
          }),
        );
        assert.deepEqual(result, { status: 'unconfirmed' });
        assert.equal(await M.countDocuments({}), 0);
        assert.equal(errors.length, 1);
        const error = errors[0][1];
        assert.ok(error instanceof mongoose.Error.ValidationError);
        assert.ok(error.errors[errorPath]);
      },
    );
  }

  test('a gate that closes between the read and the insert gives the task a second round', async () => {
    const stored = { _id: new mongoose.Types.ObjectId() };
    const calls: string[] = [];
    let creates = 0;
    configureQueue(() => ({
      create: async () => {
        calls.push('create');
        creates += 1;
        if (creates === 1) {
          throw duplicateKey();
        }
        return [stored];
      },
      findOne: async () => {
        calls.push('read');
        return null;
      },
    }));
    assert.deepEqual(await tasks.add(request()), {
      status: 'added',
      taskId: String(stored._id),
    });
    assert.deepEqual(calls, ['read', 'create', 'read', 'create']);
  });

  test('two rounds at most: a gate that keeps changing hands stays unconfirmed', async () => {
    const calls: string[] = [];
    const { errors } = configureQueue(() => ({
      create: async () => {
        calls.push('create');
        throw duplicateKey();
      },
      findOne: async () => {
        calls.push('read');
        return null;
      },
    }));
    assert.deepEqual(await tasks.add(request()), { status: 'unconfirmed' });
    assert.deepEqual(calls, ['read', 'create', 'read', 'create']);
    assert.equal(errors.length, 0, 'another add holds the gate: not an error');
  });

  test('a failed gate read is logged and unconfirmed, and inserts nothing', async () => {
    const failure = new Error('read failed');
    let creates = 0;
    const { errors } = configureQueue(() => ({
      create: async () => {
        creates += 1;
        return [{ _id: new mongoose.Types.ObjectId() }];
      },
      findOne: async () => {
        throw failure;
      },
    }));
    assert.deepEqual(await tasks.add(request()), { status: 'unconfirmed' });
    assert.equal(creates, 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0][1], failure);
  });

  test('a duplicate writes only while its task is not on a majority, and never calls create', async () => {
    const taskId = new mongoose.Types.ObjectId();
    const waiting = {
      _id: taskId,
      status: 'pending',
      previews: request().previews,
    };
    for (const [onMajority, confirms] of [
      [async () => waiting, 0],
      [async () => null, 1],
      // A server without majority reads (enableMajorityReadConcern: false).
      [async () => Promise.reject(new Error('no majority reads')), 1],
    ] as const) {
      const confirmed: unknown[] = [];
      configureQueue(() => ({
        create: async () => assert.fail('the task exists'),
        findOne: async (
          _filter: object,
          _projection: unknown,
          options: { readConcern?: unknown },
        ) => (options.readConcern ? onMajority() : waiting),
        findOneAndUpdate: async (filter: { _id: unknown }) => {
          confirmed.push(filter._id);
          return waiting;
        },
      }));
      assert.deepEqual(await tasks.add(request()), {
        status: 'in-flight',
        taskId: String(taskId),
        previews: request().previews,
      });
      assert.deepEqual(confirmed, Array(confirms).fill(taskId));
    }
  });

  test('the gate read asks the primary', async () => {
    const findOneCalls: { filter: object; options: unknown }[] = [];
    configureQueue(() => ({
      findOne: async (
        filter: object,
        _projection: unknown,
        options: unknown,
      ) => {
        findOneCalls.push({ filter, options });
        return null;
      },
      create: async () => [{ _id: new mongoose.Types.ObjectId() }],
    }));
    await tasks.add(request());
    assert.equal(findOneCalls.length, 1);
    assert.deepEqual(findOneCalls[0].options, { readPreference: 'primary' });
  });

  test('a duplicate returns the complete canonical runnable payload, not only its requested subset', async () => {
    const thumb = queueVariant();
    const large = queueVariant('large', 'webp');
    const payload = request({ previews: [large, thumb, thumb] });
    const taskId = await addedTaskId(payload);
    assert.deepEqual(await tasks.add({ ...payload, previews: [thumb] }), {
      status: 'in-flight',
      taskId,
      previews: canonicalizeVariants([thumb, large]),
    });
  });

  test('a lost merge confirms only the successor that actually holds the demand', async () => {
    const previous = new mongoose.Types.ObjectId();
    const successor = new mongoose.Types.ObjectId();
    const payload = request();
    const next = {
      _id: successor,
      status: 'processing',
      previews: payload.previews,
    };
    let reads = 0;
    let merges = 0;
    configureQueue(() => ({
      findOne: async () => {
        reads++;
        return reads === 1
          ? { _id: previous, status: 'pending', previews: [] }
          : next;
      },
      findOneAndUpdate: async (filter: { _id: unknown }) => {
        if (filter._id === successor) {
          return next;
        }
        merges++;
        return null;
      },
      create: async () => assert.fail('the successor already holds the demand'),
    }));
    assert.deepEqual(await tasks.add(payload), {
      status: 'in-flight',
      taskId: String(successor),
      previews: payload.previews,
    });
    // Two gate reads and the majority read of the successor.
    assert.deepEqual([reads, merges], [3, 1]);
  });

  test('a row that appears between the read and the insert is reported with its id in round two', async () => {
    const mediaId = fid();
    const other = await addedTaskId(request({ mediaId }));
    let reads = 0;
    configureQueue(() => ({
      create: M.create.bind(M),
      findOneAndUpdate: M.findOneAndUpdate.bind(M),
      // The first read misses the row another add has just inserted.
      findOne: (...args: Parameters<typeof M.findOne>) => {
        reads += 1;
        return reads === 1 ? Promise.resolve(null) : M.findOne(...args);
      },
    }));
    assert.deepEqual(await tasks.add(request({ mediaId })), {
      status: 'in-flight',
      taskId: other,
      previews: request().previews,
    });
    // Two gate reads and the majority read of the other add's row.
    assert.equal(reads, 3);
    assert.equal(await M.countDocuments({ fileId: mediaId }), 1);
  });
});

describe('MongoTaskQueue.add: one active task per Resizer, media, pipeline and queue', () => {
  test('a second add is in-flight with the active task id; another pipeline, Resizer, media or queue is a new task', async () => {
    const mediaId = fid();
    const first = await addedTaskId(request({ mediaId }));
    // Whatever it asks for, a request for the same media, pipeline and queue waits for the active
    // task.
    assert.deepEqual(
      await tasks.add(
        request({
          mediaId,
          previews: [queueVariant('large', 'webp')],
        }),
      ),
      { status: 'added', taskId: first },
    );
    const others = [
      await addedTaskId(request({ mediaId, pipeline: 'photo' })),
      await addedTaskId(request({ mediaId, resizer: 'listings' })),
      await addedTaskId(request()),
      await addedTaskId(request({ mediaId, queue: 'bulk' })),
    ];
    assert.equal(new Set([first, ...others]).size, 5);
    assert.equal(await M.countDocuments({ fileId: mediaId }), 4);
  });

  test('fifty concurrent adds store one active row; the others are in-flight with its id', async () => {
    const mediaId = fid();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => tasks.add(request({ mediaId }))),
    );
    const winners = addedIds(results);
    assert.equal(winners.length, 1);
    assert.deepEqual(
      results.filter((result) => result.status !== 'added'),
      Array.from({ length: 49 }, () => ({
        status: 'in-flight',
        taskId: winners[0],
        previews: request().previews,
      })),
    );
    assert.equal(await M.countDocuments({ fileId: mediaId, active: true }), 1);
    assert.equal(await M.countDocuments({ fileId: mediaId }), 1);
  });

  test('a task in retry backoff, or given back, keeps the gate', async (t) => {
    const mediaId = fid();
    const taskId = await addedTaskId(request({ mediaId }));
    const inFlight = {
      status: 'in-flight',
      taskId,
      previews: request().previews,
    };
    const leased = await tasks.claim('default', 60_000);
    assert.equal(leased?.taskId, taskId);
    assert.ok(leased);
    assert.deepEqual(await tasks.add(request({ mediaId })), inFlight);
    assert.equal(
      await tasks.fail(leased, { retryAt: new Date(Date.now() + 60_000) }, 'x'),
      true,
    );
    assert.deepEqual(await tasks.add(request({ mediaId })), inFlight);
    // The backoff passes, and the next delivery is given back (a worker shutting down).
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
    const again = await tasks.claim('default', 60_000);
    assert.equal(again?.taskId, taskId);
    assert.ok(again);
    assert.equal(await tasks.release(again), true);
    assert.deepEqual(await tasks.add(request({ mediaId })), inFlight);
    assert.equal(await M.countDocuments({ fileId: mediaId }), 1);
  });

  test('complete opens the gate: the next add is a new task', async () => {
    const mediaId = fid();
    const first = await addedTaskId(request({ mediaId }));
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(await tasks.complete(leased), true);
    const row = await M.findById(first).lean();
    assert.equal(row?.status, 'completed');
    assert.equal(row?.active, false);
    const next = await addedTaskId(request({ mediaId }));
    assert.notEqual(next, first);
    assert.equal(await M.countDocuments({ fileId: mediaId, active: true }), 1);
  });

  test('a dead task holds the gate for cooldownMs; then one of twenty adds takes it over and the dead row keeps its error', async () => {
    const mediaId = fid();
    const dead = await addedTaskId(request({ mediaId }));
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    const before = Date.now();
    assert.equal(
      await tasks.fail(leased, 'dead', 'boom', { cooldownMs: 1000 }),
      true,
    );
    const cooldownUntil = (await M.findById(dead).lean())
      ?.cooldownUntil as Date;
    assert.ok(cooldownUntil.getTime() >= before + 1000);
    assert.ok(cooldownUntil.getTime() <= Date.now() + 1000);
    assert.deepEqual(await tasks.add(request({ mediaId })), {
      status: 'in-flight',
      taskId: dead,
    });
    await sleep(1050);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => tasks.add(request({ mediaId }))),
    );
    const winners = addedIds(results);
    assert.equal(winners.length, 1);
    assert.notEqual(winners[0], dead);
    assert.deepEqual(
      results.filter((result) => result.status !== 'added'),
      Array.from({ length: 19 }, () => ({
        status: 'in-flight',
        taskId: winners[0],
        previews: request().previews,
      })),
    );
    const row = await M.findById(dead).lean();
    assert.equal(row?.status, 'dead');
    assert.equal(row?.active, false);
    assert.equal(row?.error, 'boom');
    assert.equal(await M.countDocuments({ fileId: mediaId, active: true }), 1);
  });

  test('a dead-letter without cooldownMs opens the gate at once', async () => {
    const mediaId = fid();
    const dead = await addedTaskId(request({ mediaId }));
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(await tasks.fail(leased, 'dead', 'boom'), true);
    assert.notEqual(await addedTaskId(request({ mediaId })), dead);
  });

  test('a row completed or dead-lettered by a worker from before the gate does not hold it', async () => {
    for (const status of ['completed', 'dead']) {
      const mediaId = fid();
      // The new API inserted it as the gate; an older worker finished it without touching
      // `active`, and a dead one got no cooldownUntil.
      const old = await insertRaw(mediaId, { status, active: true });
      const added = await addedTaskId(request({ mediaId }));
      assert.notEqual(added, old);
      const row = await M.findById(old).lean();
      assert.equal(row?.status, status);
      assert.equal(row?.active, false);
      assert.equal(
        await M.countDocuments({ fileId: mediaId, active: true }),
        1,
      );
    }
  });

  test('a row written before the gate, without active, does not hold it', async () => {
    const mediaId = fid();
    const old = await insertRaw(mediaId, { status: 'pending', attempts: 0 });
    const added = await addedTaskId(request({ mediaId }));
    assert.notEqual(added, old);
    assert.equal(await M.countDocuments({ fileId: mediaId }), 2);
  });

  test('a write error other than a duplicate key is logged and plainly unconfirmed; a missing model says calling again cannot help', async () => {
    const failure = new Error('MongoDB offline');
    const { errors } = configureQueue(() => ({
      findOne: async () => null,
      create: async () => {
        throw failure;
      },
    }));
    assert.deepEqual(await tasks.add(request()), { status: 'unconfirmed' });
    assert.equal(errors.length, 1);
    assert.equal(errors[0][1], failure);
    for (const missing of [null, false]) {
      const logged = configureQueue(() => missing);
      assert.deepEqual(await tasks.add(request()), {
        status: 'unconfirmed',
        retryable: false,
        causeCode: 'RESIZE_MONGO_MODEL_MISSING',
      });
      assert.equal(logged.errors.length, 1);
    }
  });

  test('a duplicate key on another unique index is logged and unconfirmed, not in-flight', async () => {
    // A host model with one more unique index. Every task gets the same `tenant`, so the second
    // add collides on it, for another media: the gate index is not involved.
    const schema = new mongoose.Schema(
      {
        ...resizeTaskFields('File'),
        tenant: { type: String, default: 'acme' },
      },
      { timestamps: true, minimize: false, autoIndex: false },
    );
    for (const [keys, options] of resizeTaskIndexes) {
      schema.index(keys, options);
    }
    schema.index({ tenant: 1 }, { unique: true });
    const Host =
      connection.models.ResizeTaskWithTenant ??
      connection.model('ResizeTaskWithTenant', schema);
    await Host.createIndexes();
    await Host.deleteMany({});
    const { errors } = configureQueue(() => Host);
    assert.equal((await tasks.add(request())).status, 'added');
    assert.deepEqual(await tasks.add(request()), { status: 'unconfirmed' });
    assert.equal(errors.length, 1);
    assert.equal((errors[0][1] as { code?: unknown }).code, 11000);
    assert.equal(await Host.countDocuments({ active: true }), 1);
  });

  test('a duplicate key that does not name exactly the gate index keys is a write error', async () => {
    const message =
      'E11000 duplicate key error index: resizer_1_fileId_1_pipeline_1_queue_1';
    for (const failure of [
      Object.assign(new Error(message), { code: 11000 }), // no keyPattern
      Object.assign(new Error(message), {
        code: 11000,
        keyPattern: { resizer: 1, fileId: 1 },
      }),
      // The gate keys of a build before the gate included the queue.
      Object.assign(new Error(message), {
        code: 11000,
        keyPattern: { resizer: 1, fileId: 1, pipeline: 1 },
      }),
      Object.assign(new Error(message), {
        code: 11000,
        keyPattern: { resizer: 1, fileId: 1, pipeline: 1, queue: 1, tenant: 1 },
      }),
      new Error(message), // only the message says so
    ]) {
      const { errors } = configureQueue(() => ({
        findOne: async () => null,
        create: async () => {
          throw failure;
        },
      }));
      assert.deepEqual(await tasks.add(request()), { status: 'unconfirmed' });
      assert.equal(errors.length, 1);
      assert.equal(errors[0][1], failure);
    }
  });
});

describe('MongoTaskQueue.findActive', () => {
  test('returns the one pending or processing task, and [] for a dead row that still holds the gate', async () => {
    const payload = request({ pipeline: 'photo' });
    const taskId = await addedTaskId(payload);
    const query = {
      resizer: 'default',
      mediaId: payload.mediaId,
      pipeline: 'photo',
      queue: 'default',
    };
    const receipt = [
      { taskId, previews: canonicalizeVariants(payload.previews) },
    ];
    const active = async () =>
      (await tasks.findActive(query)).map(({ taskId, previews }) => ({
        taskId,
        previews: canonicalizeVariants(previews),
      }));
    assert.deepEqual(await active(), receipt);
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.deepEqual(await active(), receipt);
    for (const other of [
      { ...query, pipeline: 'default' },
      { ...query, mediaId: fid() },
      { ...query, queue: 'bulk' },
    ]) {
      assert.deepEqual(await tasks.findActive(other), []);
    }
    assert.equal(
      await tasks.fail(leased, 'dead', 'boom', { cooldownMs: 60_000 }),
      true,
    );
    assert.deepEqual(await tasks.findActive(query), []);
    // The dead row is still the gate: nothing will run, and nothing is reported.
    assert.deepEqual(await tasks.add(payload), {
      status: 'in-flight',
      taskId,
    });
  });

  test('reports neither a row left active by a worker from before the gate nor a row written before it', async () => {
    const mediaId = fid();
    await insertRaw(mediaId, { status: 'completed', active: true });
    await insertRaw(mediaId, { status: 'pending', attempts: 0 });
    assert.deepEqual(
      await tasks.findActive({
        resizer: 'default',
        mediaId,
        pipeline: 'default',
        queue: 'default',
      }),
      [],
    );
  });

  test('only returns the task of the asking Resizer and queue', async () => {
    const mediaId = fid();
    const payload = request({ mediaId, pipeline: 'photo' });
    await addedTaskId(request({ ...payload, resizer: 'listings' }));
    await addedTaskId(payload);
    const bulk = await addedTaskId(request({ ...payload, queue: 'bulk' }));
    const active = await tasks.findActive({
      resizer: 'default',
      mediaId,
      pipeline: 'photo',
      queue: 'bulk',
    });
    assert.deepEqual(
      active.map(({ taskId, previews }) => ({
        taskId,
        previews: canonicalizeVariants(previews),
      })),
      [{ taskId: bulk, previews: canonicalizeVariants(payload.previews) }],
    );
  });

  test('profile ensure confirms the active Mongo task through its complete receipt', async () => {
    const file: import('../../types.d.ts').MediaLike = {
      id: fid(),
      original: {
        storageRef: { key: 'o' },
        sourceRevision: 'source-1',
        format: 'png',
        width: 640,
        height: 480,
      },
      previews: [],
    };
    const resizer = new Resizer({
      profiles: {
        thumb: {
          mode: 'cover',
          width: 300,
          height: 300,
          formats: ['jpeg'],
        },
      },
      storage: fakeStorage,
      config: makeImageConfig(),
      tasks,
      media: docMedia(new Map([[String(file.id), file]])),
      logger,
    });
    const first = (
      await resizer.ensure(String(file.id), ['thumb'], {
        mode: 'queue',
      })
    ).results;
    const repeated = (
      await resizer.ensure(String(file.id), ['thumb'], {
        mode: 'queue',
      })
    ).results;
    assert.equal(first[0].status, 'accepted');
    assert.equal(repeated[0].status, 'accepted');
    if (first[0].status === 'accepted' && repeated[0].status === 'accepted') {
      assert.equal(first[0].taskId, repeated[0].taskId);
    }
    assert.equal(await M.countDocuments({ fileId: file.id }), 1);
  });
});

// Lazy profile demand against the real gate index, without a lock store.
describe('the gate under concurrent reads (MongoDB)', () => {
  function reader() {
    const fileId = fid();
    const media: import('../../types.d.ts').MediaLike = {
      id: fileId,
      original: {
        storageRef: { key: 'o' },
        sourceRevision: 'source-1',
        format: 'png',
        width: 640,
        height: 480,
      },
      previews: [],
      resizeGenerations: {},
    };
    const resizer = new Resizer({
      profiles: {
        small: {
          mode: 'cover',
          width: 10,
          height: 10,
          formats: ['webp'],
        },
        large: {
          mode: 'cover',
          width: 20,
          height: 20,
          formats: ['webp'],
        },
      },
      storage: fakeStorage,
      config: makeImageConfig(),
      tasks,
      media: docMedia(new Map([[fileId, media]])),
      logger,
    });
    return {
      fileId,
      read: (names: readonly ('small' | 'large')[] = ['small']) =>
        resizer.readAndQueue(media, names),
    };
  }

  test('a repeated demand confirms through one primary gate read and one majority read, without findActive', async (t) => {
    const { read } = reader();
    const first = await read();
    assert.equal(first.results[0].status, 'accepted');
    const findOne = M.findOne.bind(M);
    const reads: {
      readPreference?: string;
      readConcern?: { level: string };
    }[] = [];
    t.mock.method(M, 'findOne', (...args: Parameters<typeof M.findOne>) => {
      reads.push((args[2] ?? {}) as (typeof reads)[number]);
      return findOne(...args);
    });
    const repeated = await read();
    assert.deepEqual(repeated.results, first.results);
    assert.deepEqual(
      reads.map(({ readPreference, readConcern }) => [
        readPreference,
        readConcern?.level,
      ]),
      [
        ['primary', undefined],
        ['primary', 'majority'],
      ],
    );
  });

  test('1000 concurrent reads of a cold media create one task row', async () => {
    // Exercise the unique gate even when a busy CI host takes longer than a
    // request deadline to run the first Mongo callback. Timeouts have separate tests.
    const { errors } = configureQueue(undefined, { enqueueTimeoutMs: 10_000 });
    const { fileId, read } = reader();
    const results = await Promise.all(
      Array.from({ length: 1000 }, () => read()),
    );
    assert.equal(
      results.filter(
        ({ view }) => view.length !== 1 || view[0].status !== 'missing',
      ).length,
      0,
      'every read reports the one missing variant',
    );
    const ids = new Set(
      results.map(({ results: [result] }) => {
        assert.equal(result.status, 'accepted');
        return result.taskId;
      }),
    );
    assert.equal(ids.size, 1);
    assert.equal(await M.countDocuments({ fileId }), 1);
    // The other 999 adds met the gate index and were in flight, never a write error.
    assert.deepEqual(errors, []);
  });

  test('a task in retry backoff blocks new tasks', async () => {
    const { fileId, read } = reader();
    await read();
    const leased = await tasks.claim('default', 60_000);
    assert.ok(leased);
    assert.equal(
      await tasks.fail(leased, { retryAt: new Date(Date.now() + 60_000) }, 'x'),
      true,
    );
    // Ten reads, one of them of a new size: the gate is per media, pipeline and queue.
    await Promise.all([
      ...Array.from({ length: 9 }, () => read()),
      read(['large']),
    ]);
    assert.equal(await M.countDocuments({ fileId }), 1);
    const row = await M.findOne({ fileId }).lean();
    assert.equal(row?.status, 'pending');
  });
});

describe('MongoTaskQueue.claim', () => {
  test('claims the task that became due first; while leased it is due when the lease ends', async () => {
    // The later-due row is older and goes in first: _id, createdAt and due order disagree. Both
    // due times come from one reading of the clock: a stall between the inserts (5 s was seen on
    // a loaded machine) must not swap them.
    const now = Date.now();
    await insert({ availableAt: new Date(now - 1000) }, new Date(1000));
    const first = await insert(
      { availableAt: new Date(now - 5000) },
      new Date(5000),
    );
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(leased.taskId, String(first._id));
    assert.equal(leased.attempts, 1);
    assert.ok(leased.token);
    const row = await M.findById(leased.taskId).lean();
    assert.ok(row);
    assert.equal(row.status, 'processing');
    // Which pod holds the lease: every container's main process is pid 1.
    assert.equal(row.leasedBy, `${hostname().slice(0, 64)}:${process.pid}`);
    assert.equal(
      (row.availableAt as Date).getTime(),
      (row.leaseExpiresAt as Date).getTime(),
    );
  });

  test('a task in backoff is not claimed before its availableAt', async () => {
    await insert({ availableAt: new Date(Date.now() + 60_000) });
    const due = await insert({ availableAt: past() });
    // A long lease, so the claimed task is not due again before the second claim.
    assert.equal(
      (await tasks.claim('default', 60_000))?.taskId,
      String(due._id),
    );
    assert.equal(await tasks.claim('default', 300), null);
  });

  test('a legacy pending row keeps its retry time from leaseExpiresAt', async (t) => {
    // Written by the previous code: the retry time five minutes ahead, no availableAt.
    const start = Date.now();
    const legacy = await insert({
      leaseExpiresAt: new Date(start + 5 * 60_000),
    });
    await M.collection.updateOne(
      { _id: legacy._id },
      { $unset: { availableAt: '' } },
    );
    assert.equal(await tasks.claim('default', 300), null);
    t.mock.timers.enable({ apis: ['Date'], now: start + 5 * 60_000 + 1000 });
    assert.equal(
      (await tasks.claim('default', 300))?.taskId,
      String(legacy._id),
    );
  });

  test('a retry written by an older worker (availableAt passed, leaseExpiresAt ahead) waits', async () => {
    const retried = await insert({
      availableAt: past(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(await tasks.claim('default', 300), null);
    await M.updateOne(
      { _id: retried._id },
      { $set: { leaseExpiresAt: past() } },
    );
    assert.equal(
      (await tasks.claim('default', 300))?.taskId,
      String(retried._id),
    );
  });

  test('rows written before availableAt existed: pending is due at once, processing once its lease ends', async () => {
    const pending = await insert({});
    const expired = await insert({
      status: 'processing',
      leaseExpiresAt: past(),
    });
    await insert({
      status: 'processing',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await M.collection.updateMany({}, { $unset: { availableAt: '' } });
    // Long leases, so neither claimed task is due again before the last claim.
    const claimed = [
      (await tasks.claim('default', 60_000))?.taskId,
      (await tasks.claim('default', 60_000))?.taskId,
    ];
    assert.deepEqual(
      claimed.sort(),
      [String(pending._id), String(expired._id)].sort(),
    );
    assert.equal(await tasks.claim('default', 300), null);
  });

  test('a live lease is respected even when its availableAt was not moved (an older worker)', async () => {
    const leased = await insert({
      status: 'processing',
      availableAt: past(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.equal(await tasks.claim('default', 300), null);
    await M.updateOne(
      { _id: leased._id },
      { $set: { leaseExpiresAt: past() } },
    );
    assert.equal(
      (await tasks.claim('default', 300))?.taskId,
      String(leased._id),
    );
  });

  test('reclaims an expired processing lease and bumps attempts', async () => {
    await insert({
      status: 'processing',
      leaseExpiresAt: past(),
      availableAt: past(),
      attempts: 1,
    });
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(leased.attempts, 2);
    assert.equal(
      (await M.findById(leased.taskId).lean())?.status,
      'processing',
    );
  });

  test('claims exhausted pending and expired processing tasks so the core can dead-letter them', async () => {
    const expired = await insert({
      status: 'processing',
      leaseExpiresAt: past(),
      availableAt: past(),
      attempts: 3,
    });
    const pending = await insert({
      status: 'pending',
      availableAt: new Date(Date.now() - 1000),
      attempts: 3,
    });
    const a = await tasks.claim('default', 300);
    const b = await tasks.claim('default', 300);
    assert.equal(a?.taskId, String(expired._id));
    assert.equal(b?.taskId, String(pending._id));
    assert.equal(a?.attempts, 4);
    assert.equal(b?.attempts, 4);
  });

  test('two concurrent claims never claim the same single task', async () => {
    await insert();
    const [a, b] = await Promise.all([
      tasks.claim('default', 300),
      tasks.claim('default', 300),
    ]);
    assert.equal((a === null) !== (b === null), true);
  });

  test('claim with resizers takes only their tasks; a row without a resizer belongs to default', async () => {
    const own = await addedTaskId(request());
    const listings = await addedTaskId(request({ resizer: 'listings' }));
    // Written before tasks recorded their Resizer (and before the gate).
    const { insertedId } = await M.collection.insertOne({
      fileId: new mongoose.Types.ObjectId(),
      queue: 'default',
      pipeline: 'default',
      previews: [],
      status: 'pending',
      attempts: 0,
      availableAt: past(),
    });
    // A long lease: a 300 ms one could end between two claims on a loaded machine, and the task
    // would be claimed again.
    const claimFor = async (resizers: string[]) =>
      (await tasks.claim('default', 60_000, undefined, { resizers }))?.taskId;
    assert.equal(await claimFor(['listings']), listings);
    assert.equal(await claimFor(['listings']), undefined);
    assert.deepEqual(
      [await claimFor(['default']), await claimFor(['default'])].sort(),
      [own, String(insertedId)].sort(),
    );
    assert.equal(await claimFor(['default']), undefined);
  });

  // The claim's own filter and sort, explained against thousands of tasks that are not due: tasks
  // in backoff and live leases must stay outside the index bounds, so after an outage a claim
  // still reads about one document, with no in-memory sort.
  async function explainClaim(): Promise<{
    docs: number;
    keys: number;
    plan: string;
  }> {
    let captured:
      | { filter: object; update: object; options: { sort?: object } }
      | undefined;
    const recording = new Proxy(M, {
      get(target, property, receiver) {
        if (property === 'findOneAndUpdate') {
          return async (
            filter: object,
            update: object,
            options: { sort?: object },
          ) => {
            captured = { filter, update, options };
            return null;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    await new MongoTaskQueue({ model: recording }).claim('default', 300);
    assert.ok(captured && connection.db);
    const explained = await connection.db.command({
      explain: {
        findAndModify: M.collection.collectionName,
        query: captured.filter,
        sort: captured.options.sort,
        update: captured.update,
      },
      verbosity: 'executionStats',
    });
    return {
      docs: explained.executionStats.totalDocsExamined,
      keys: explained.executionStats.totalKeysExamined,
      plan: JSON.stringify(explained.queryPlanner.winningPlan),
    };
  }

  async function seedNotDue() {
    const row = (status: string, at: number, extra: object = {}) => ({
      fileId: new mongoose.Types.ObjectId(),
      queue: 'default',
      resizer: 'default',
      pipeline: 'default',
      previews: [],
      status,
      attempts: 1,
      availableAt: new Date(at),
      ...extra,
    });
    const later = Date.now() + 300_000;
    const leaseEnd = Date.now() + 60_000;
    await M.collection.insertMany([
      ...Array.from({ length: 2000 }, () => row('pending', later)),
      ...Array.from({ length: 50 }, () =>
        row('processing', leaseEnd, { leaseExpiresAt: new Date(leaseEnd) }),
      ),
      ...Array.from({ length: 500 }, () => row('completed', 0)),
    ]);
  }

  for (const scenario of ['a due task', 'an expired lease'] as const) {
    test(`claiming ${scenario} among 2000 tasks in backoff and 50 live leases reads one document`, async () => {
      await seedNotDue();
      const due =
        scenario === 'a due task'
          ? await insert({ availableAt: past() })
          : await insert({
              status: 'processing',
              availableAt: past(),
              leaseExpiresAt: past(),
            });
      const { docs, keys, plan } = await explainClaim();
      assert.ok(docs <= 1, `documents examined: ${docs}`);
      assert.ok(keys <= 10, `index keys examined: ${keys}`);
      assert.doesNotMatch(plan, /"stage":"SORT"/, 'no in-memory sort');
      assert.doesNotMatch(plan, /COLLSCAN/);
      assert.match(plan, /"availableAt":1/);
      assert.equal(
        (await tasks.claim('default', 300))?.taskId,
        String(due._id),
      );
    });
  }

  test('when nothing is due, a claim reads no document', async () => {
    await seedNotDue();
    const { docs, plan } = await explainClaim();
    assert.equal(docs, 0);
    assert.doesNotMatch(plan, /"stage":"SORT"/);
    assert.equal(await tasks.claim('default', 300), null);
  });
});

describe('MongoTaskQueue named queues and task events', () => {
  test('claim takes only the requested queue; rows without a queue read as default', async () => {
    await insert({ queue: 'bulk' }, past());
    const legacy = await insert({}, past());
    await M.collection.updateOne(
      { _id: legacy._id },
      { $unset: { queue: '', resizer: '' } },
    );
    // Long leases: a 300 ms one could end before the last claim on a loaded machine.
    const fromDefault = await tasks.claim('default', 60_000);
    assert.equal(fromDefault?.taskId, String(legacy._id));
    assert.equal((await tasks.claim('bulk', 60_000))?.queue, 'bulk');
    assert.equal(await tasks.claim('default', 60_000), null);
  });

  test('the default queue claim ignores tasks waiting on bulk', async () => {
    // The new atomic API makes the queue argument explicit.
    await insert({ queue: 'bulk' }, past());
    assert.equal(await tasks.claim('default', 300), null);
  });

  test('add stores resizer and queue; the same request on another queue is a separate task', async () => {
    const payload = request({
      resizer: 'listings',
      queue: 'bulk',
      previews: [queueVariant('thumb', 'webp')],
    });
    const taskId = await addedTaskId(payload);
    const other = await addedTaskId(request({ ...payload, queue: 'default' }));
    assert.notEqual(other, taskId);
    const row = await M.findById(taskId).lean();
    assert.equal(row?.resizer, 'listings');
    assert.equal(row?.queue, 'bulk');
    // A task waiting on bulk with no bulk worker never blocks the default queue's claim.
    const claimed = await tasks.claim('default', 300);
    assert.equal(claimed?.taskId, other);
  });

  test('a completed task event reports its resizer and queue', async () => {
    await insert({ resizer: 'listings', queue: 'bulk' }, past());
    const rec = await consumeOne(async () => {}, makeEvents(), 'bulk');
    const [[task]] = rec.completed;
    assert.equal(task.resizer, 'listings');
    assert.equal(task.queue, 'bulk');
  });

  test('a legacy task event reports resizer and queue default', async () => {
    const legacy = await insert({}, past());
    await M.collection.updateOne(
      { _id: legacy._id },
      { $unset: { queue: '', resizer: '' } },
    );
    const rec = await consumeOne(async () => {});
    const [[task]] = rec.completed;
    assert.equal(task.resizer, 'default');
    assert.equal(task.queue, 'default');
  });

  test('a throwing onEvent does not undo completion', async () => {
    const { errors } = configureQueue();
    const inserted = await insert({}, past());
    const consumer = startConsumer(async () => {}, {
      onEvent: () => {
        consumer.ctrl.abort();
        throw new Error('observer bug');
      },
    });
    await consumer.done;
    assert.equal((await M.findById(inserted._id).lean())?.status, 'completed');
    assert.ok(
      errors.some((error) =>
        String(error[0]).includes('completed event handler'),
      ),
    );
  });

  test('a throwing onEvent does not stop the worker loop', async () => {
    const first = await insert({}, new Date(1000));
    const second = await insert({}, new Date(2000));
    const seen: string[] = [];
    const consumer = startConsumer(
      async (task) => {
        seen.push(task.taskId);
      },
      {
        onEvent: async (_event, task) => {
          if (task.taskId === String(second._id)) {
            consumer.ctrl.abort();
          }
          throw new Error('observer bug');
        },
      },
    );
    await consumer.done;
    assert.deepEqual(seen, [String(first._id), String(second._id)]);
    assert.equal((await M.findById(second._id).lean())?.status, 'completed');
  });

  test('the Consumer consumes only its queue', async () => {
    const bulk = await insert({ queue: 'bulk' }, new Date(1000));
    const own = await insert({}, new Date(2000));
    const seen: string[] = [];
    const consumer = startConsumer(async (task) => {
      seen.push(task.taskId);
    });
    await waitFor(
      async () => (await M.findById(own._id).lean())?.status === 'completed',
    );
    await sleep(40);
    consumer.ctrl.abort();
    await consumer.done;
    assert.deepEqual(seen, [String(own._id)]);
    assert.equal((await M.findById(bulk._id).lean())?.status, 'pending');
  });
});

describe('MongoTaskQueue.complete fencing', () => {
  test('a valid token completes the task and reports a LeasedTask event', async () => {
    const inserted = await insert();
    const rec = await consumeOne(async () => {});
    const task = rec.completed[0][0];
    const row = await M.findById(task.taskId).lean();
    assert.equal(row?.status, 'completed');
    assert.ok(row?.completedAt);
    assert.equal(task.mediaId, String(inserted.fileId));
    assert.equal(task.taskId, String(inserted._id));
    assert.equal('fileId' in task, false);
    assert.equal('leaseToken' in task, false);
    assert.equal('token' in task, false);
    assert.equal(task.attempts, 1);
  });

  test('a lapsed but unreclaimed lease can still complete because the token fences writes', async () => {
    await insert();
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    await M.updateOne(
      { _id: leased.taskId },
      { $set: { leaseExpiresAt: past() } },
    );
    assert.equal(await tasks.complete(leased), true);
    assert.equal((await M.findById(leased.taskId).lean())?.status, 'completed');
  });

  test('a reclaimed lease with a new token rejects the old token', async () => {
    await insert();
    const first = await tasks.claim('default', 300);
    assert.ok(first);
    // The lease ends: it is next claimable then.
    await M.updateOne(
      { _id: first.taskId },
      { $set: { leaseExpiresAt: past(), availableAt: past() } },
    );
    const second = await tasks.claim('default', 300);
    assert.ok(second);
    assert.notEqual(second.token, first.token);
    assert.equal(await tasks.complete(first), false);
    assert.equal((await M.findById(first.taskId).lean())?.status, 'processing');
  });

  test('a stale token causes no state change and no completed event', async () => {
    const inserted = await insert();
    const rec = makeEvents();
    const consumer = startConsumer(
      async (task) => {
        await M.updateOne(
          { _id: task.taskId },
          { $set: { leaseToken: 'another-worker' } },
        );
        consumer.ctrl.abort();
      },
      { onEvent: rec.onEvent },
    );
    await consumer.done;
    assert.equal((await M.findById(inserted._id).lean())?.status, 'processing');
    assert.equal(rec.completed.length, 0);
  });

  test('a completed task cannot be completed, renewed, or failed again', async () => {
    await insert();
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(await tasks.complete(leased), true);
    assert.equal(await tasks.complete(leased), false);
    assert.equal(await tasks.renew(leased, 300), false);
    assert.equal(await tasks.fail(leased, 'dead', 'late failure'), false);
    const row = await M.findById(leased.taskId).lean();
    assert.equal(row?.status, 'completed');
    assert.equal(row?.deadAt, undefined);
    assert.equal(row?.error, undefined);
  });
});

describe('MongoTaskQueue.fail and the Consumer retry policy', () => {
  test('only a persisted demand continuation notifies a dead-letter caller', async () => {
    const payload = request();
    const taskId = await addedTaskId(payload);
    const claimed = await tasks.claim('default', 5_000);
    assert.ok(claimed);
    await tasks.add({ ...payload, previews: [queueVariant('large')] });
    let continued = 0;
    const opts = {
      cooldownMs: 60_000,
      onContinued: () => {
        continued++;
      },
    };
    assert.equal(await tasks.fail(claimed, 'dead', 'old failure', opts), true);
    assert.equal(continued, 1);
    const pending = await M.findById(taskId).lean();
    assert.equal(pending?.status, 'pending');
    assert.equal(pending?.attempts, 0);
    assert.equal(pending?.deadAt, undefined);
    assert.equal(pending?.cooldownUntil, undefined);
    assert.equal(
      await tasks.fail(claimed, 'dead', 'stale failure', opts),
      false,
    );
    assert.equal(continued, 1);
    const next = await tasks.claim('default', 5_000);
    assert.ok(next);
    assert.equal(await tasks.fail(next, 'dead', 'final failure', opts), true);
    assert.equal(continued, 1);
    assert.equal((await M.findById(taskId).lean())?.status, 'dead');
  });
  test('below maxAttempts returns to pending with a future retry date and failed event', async () => {
    const inserted = await insert();
    const before = Date.now();
    const rec = await consumeOne(async () => {
      throw new Error('boom');
    });
    const row = await M.findById(inserted._id).lean();
    assert.ok(row);
    assert.equal(row.status, 'pending');
    assert.equal(row.leaseToken, null);
    assert.equal(row.leaseExpiresAt, null);
    assert.ok((row.availableAt as Date).getTime() > before);
    assert.equal(rec.failed.length, 1);
    assert.equal(rec.dead.length, 0);
  });

  test('RESIZE_NO_ORIGINAL is dead-lettered on the first failure', async () => {
    const inserted = await insert();
    const rec = await consumeOne(async (task) => {
      throw new ResizeNoOriginalError(task.mediaId);
    });
    const row = await M.findById(inserted._id).lean();
    assert.equal(row?.status, 'dead');
    assert.equal(row?.attempts, 1);
    assert.ok(row?.deadAt);
    assert.match(String(row?.error), /no original/i);
    assert.equal(rec.dead.length, 1);
    assert.equal(rec.failed.length, 0);
  });

  test('RESIZE_NO_ORIGINAL with a stale token is a fenced no-op with no event', async () => {
    const inserted = await insert();
    const rec = makeEvents();
    // Stop once the fenced fail has run (a shutdown before it would give the task back instead).
    const failResults: boolean[] = [];
    const realFail = tasks.fail.bind(tasks);
    tasks.fail = async (...args) => {
      const held = await realFail(...args);
      failResults.push(held);
      consumer.ctrl.abort();
      return held;
    };
    const consumer = startConsumer(
      async (task) => {
        await M.updateOne(
          { _id: task.taskId },
          { $set: { leaseToken: 'another-worker' } },
        );
        throw new ResizeNoOriginalError(task.mediaId);
      },
      { onEvent: rec.onEvent },
    );
    await consumer.done;
    assert.deepEqual(failResults, [false]);
    const row = await M.findById(inserted._id).lean();
    assert.equal(row?.status, 'processing');
    assert.equal(row?.deadAt, undefined);
    assert.equal(rec.dead.length, 0);
    assert.equal(rec.failed.length, 0);
  });

  test('at maxAttempts the task dies with its stored error and dead-letter event', async () => {
    const inserted = await insert({ attempts: 2 });
    const rec = await consumeOne(async () => {
      throw new Error('permanent');
    });
    const row = await M.findById(inserted._id).lean();
    assert.equal(row?.status, 'dead');
    assert.equal(row?.attempts, 3);
    assert.ok(row?.deadAt);
    assert.match(String(row?.error), /permanent/);
    assert.equal(rec.dead.length, 1);
    assert.equal(rec.failed.length, 0);
  });

  test('a permanently incomplete variant reaches dead-letter with its identity', async () => {
    const inserted = await insert({ attempts: 2 });
    const rec = await consumeOne(async (task) => {
      throw new ResizeGenerateError({
        mediaId: task.mediaId,
        failed: 1,
        requested: 2,
        missing: ['300x300:webp:none'],
        message: 'resize worker incomplete: 300x300:webp:none',
        code: 'RESIZE_WORKER_INCOMPLETE',
      });
    });
    const row = await M.findById(inserted._id).lean();
    assert.equal(row?.status, 'dead');
    assert.match(String(row?.error), /300x300:webp:none/);
    assert.equal(rec.dead.length, 1);
  });

  test('a pending retry cannot be claimed until its backoff elapses', async (t) => {
    await insert();
    // Date stands still until the test moves it past the backoff: on a loaded machine the calls
    // before the "not yet" claim could take longer than the 150 ms backoff. (Taken after the
    // insert, whose schema default reads the real Date.now.)
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    const retryAt = new Date(Date.now() + 150);
    assert.equal(await tasks.fail(leased, { retryAt }, 'boom'), true);
    const row = await M.findById(leased.taskId).lean();
    assert.ok(row);
    assert.equal((row.availableAt as Date).getTime(), retryAt.getTime());
    assert.equal(row.leaseExpiresAt, null); // no lease while it waits
    assert.equal(row?.leaseToken, null);
    assert.equal(row?.error, 'boom');
    assert.equal(await tasks.claim('default', 300), null);
    t.mock.timers.tick(151);
    const reclaimed = await tasks.claim('default', 300);
    assert.ok(reclaimed);
    assert.equal(reclaimed.taskId, leased.taskId);
    assert.equal(reclaimed.attempts, 2);
    assert.notEqual(reclaimed.token, leased.token);
  });

  for (const next of [
    { retryAt: new Date(Date.now() + 60_000) },
    'dead',
  ] as const) {
    test(
      'fail fences a stale token for ' +
        (next === 'dead' ? 'dead-letter' : 'retry'),
      async () => {
        await insert();
        const leased = await tasks.claim('default', 300);
        assert.ok(leased);
        assert.equal(
          await tasks.fail({ ...leased, token: 'stale' }, next, 'stale error'),
          false,
        );
        const row = await M.findById(leased.taskId).lean();
        assert.equal(row?.status, 'processing');
        assert.equal(row?.leaseToken, leased.token);
        assert.equal(row?.error, undefined);
      },
    );
  }

  test('direct dead-letter stores the supplied error and deadAt', async () => {
    await insert();
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(await tasks.fail(leased, 'dead', 'fatal error'), true);
    const row = await M.findById(leased.taskId).lean();
    assert.equal(row?.status, 'dead');
    assert.equal(row?.error, 'fatal error');
    assert.ok(row?.deadAt instanceof Date);
    assert.equal(await tasks.fail(leased, 'dead', 'again'), false);
  });
});

describe('MongoTaskQueue.release', () => {
  test('returns a claimed task to pending, due at once, without counting the delivery', async () => {
    const inserted = await insert({ attempts: 2, error: 'earlier failure' });
    const leased = await tasks.claim('default', 60_000);
    assert.ok(leased);
    assert.equal(leased.attempts, 3);
    assert.equal(await tasks.release(leased), true);
    const row = await M.findById(inserted._id).lean();
    assert.equal(row?.status, 'pending');
    assert.equal(row?.attempts, 2);
    assert.equal(row?.leaseToken, null);
    assert.equal(row?.leaseExpiresAt, null);
    assert.ok(row && (row.availableAt as Date).getTime() <= Date.now());
    assert.equal(row?.error, 'earlier failure');
    const again = await tasks.claim('default', 300);
    assert.equal(again?.taskId, leased.taskId);
    assert.equal(again?.attempts, 3);
    assert.notEqual(again?.token, leased.token);
  });

  test('a stale token releases nothing', async () => {
    await insert();
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(await tasks.release({ ...leased, token: 'stale' }), false);
    const row = await M.findById(leased.taskId).lean();
    assert.equal(row?.status, 'processing');
    assert.equal(row?.leaseToken, leased.token);
    assert.equal(row?.attempts, 1);
    assert.equal(await tasks.complete(leased), true);
    assert.equal(await tasks.release(leased), false);
  });
});

describe('MongoTaskQueue task times', () => {
  test('claim sets startedAt; a second delivery sets it again', async () => {
    const inserted = await insert();
    const before = Date.now();
    const first = await tasks.claim('default', 300);
    assert.ok(first);
    const row = await M.findById(inserted._id).lean();
    assert.ok(row?.startedAt instanceof Date);
    const started = (row.startedAt as Date).getTime();
    assert.ok(started >= before && started <= Date.now());
    // The claim's own instant: the lease runs from it.
    assert.equal((row.leaseExpiresAt as Date).getTime() - started, 300);
    assert.equal(row.finishedAt, undefined);

    // The lease ends unrenewed, and a later delivery starts.
    await M.updateOne(
      { _id: inserted._id },
      { $set: { leaseExpiresAt: past(), availableAt: past() } },
    );
    await sleep(5);
    const second = await tasks.claim('default', 300);
    assert.equal(second?.taskId, first.taskId);
    assert.equal(second?.attempts, 2);
    const again = await M.findById(inserted._id).lean();
    assert.ok(again?.startedAt instanceof Date);
    const restarted = (again.startedAt as Date).getTime();
    assert.ok(restarted > started, 'the latest delivery overwrites the start');
    assert.equal((again.leaseExpiresAt as Date).getTime() - restarted, 300);
    assert.equal(again.finishedAt, undefined);
  });

  test('complete and a dead-letter set finishedAt; a retry and a release do not', async () => {
    const done = await insert();
    const completing = await tasks.claim('default', 300);
    assert.equal(completing?.taskId, String(done._id));
    assert.equal(await tasks.complete(completing), true);
    const completed = await M.findById(done._id).lean();
    assert.ok(completed?.finishedAt instanceof Date);
    assert.equal(
      (completed.finishedAt as Date).getTime(),
      (completed.completedAt as Date).getTime(),
    );
    assert.ok(
      (completed.startedAt as Date).getTime() <=
        (completed.finishedAt as Date).getTime(),
    );

    const failing = await insert();
    const dying = await tasks.claim('default', 300);
    assert.equal(dying?.taskId, String(failing._id));
    assert.equal(await tasks.fail(dying, 'dead', 'fatal'), true);
    const dead = await M.findById(failing._id).lean();
    assert.ok(dead?.finishedAt instanceof Date);
    assert.equal(
      (dead.finishedAt as Date).getTime(),
      (dead.deadAt as Date).getTime(),
    );

    // The row holds a finish time already, so a retry or release that cleared it would show; the
    // pause makes a write of either time at the give-back show too.
    const earlier = new Date(Date.now() - 3_600_000);
    for (const giveBack of [
      (task: ClaimedTask) =>
        tasks.fail(task, { retryAt: new Date(Date.now() + 60_000) }, 'boom'),
      (task: ClaimedTask) => tasks.release(task),
    ]) {
      const waiting = await insert({ finishedAt: earlier });
      const leased = await tasks.claim('default', 300);
      assert.ok(leased);
      assert.equal(leased.taskId, String(waiting._id));
      const claimed = await M.findById(waiting._id).lean();
      assert.ok(claimed?.startedAt instanceof Date);
      await sleep(5);
      assert.equal(await giveBack(leased), true);
      const row = await M.findById(waiting._id).lean();
      assert.ok(row);
      assert.equal(row.status, 'pending');
      assert.equal(
        (row.startedAt as Date).getTime(),
        (claimed.startedAt as Date).getTime(),
      );
      assert.equal((row.finishedAt as Date).getTime(), earlier.getTime());
    }
  });

  test('a strict model without startedAt and finishedAt still verifies and completes tasks', async () => {
    // A model ejected before the times existed: strict mode drops them from every write, and
    // nothing else changes, because the gate and the lease never read them.
    const {
      startedAt: _startedAt,
      finishedAt: _finishedAt,
      ...fields
    } = resizeTaskFields('File');
    assert.equal('startedAt' in fields, false);
    const name = 'ResizeTaskWithoutTimes';
    let Strict = connection.models[name];
    if (!Strict) {
      const schema = new mongoose.Schema(fields, {
        timestamps: true,
        minimize: false,
        autoIndex: false,
      });
      for (const [keys, options] of resizeTaskIndexes) {
        schema.index(keys, options);
      }
      Strict = connection.model<Record<string, unknown>>(name, schema);
      await Strict.createCollection();
      await Strict.createIndexes();
    }
    // A clean collection, whatever an earlier run of this test left in it.
    await Strict.deleteMany({});
    const { errors } = configureQueue(() => Strict);

    await tasks.verify();
    const added = await tasks.add(request());
    assert.equal(added.status, 'added');
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    assert.equal(leased.taskId, added.taskId);
    assert.equal(await tasks.complete(leased), true);

    const row = await Strict.findById(added.taskId).lean();
    assert.ok(row);
    assert.equal(row.status, 'completed');
    assert.ok(row.completedAt instanceof Date);
    assert.equal(row.active, false);
    assert.equal('startedAt' in row, false);
    assert.equal('finishedAt' in row, false);
    assert.deepEqual(errors, []);
  });
});

describe('MongoTaskQueue.renew fencing', () => {
  test('a valid token extends the lease; a stale token does not match', async () => {
    await insert();
    const leased = await tasks.claim('default', 300);
    assert.ok(leased);
    const initial = await M.findById(leased.taskId).lean();
    assert.ok(initial);
    const firstExpiry = (initial.leaseExpiresAt as Date).getTime();
    assert.equal(await tasks.renew(leased, 1000), true);
    const row = await M.findById(leased.taskId).lean();
    assert.ok(row);
    const expiry = (row.leaseExpiresAt as Date).getTime();
    assert.ok(expiry > firstExpiry);
    // The task stays unclaimable until the renewed lease ends.
    assert.equal((row.availableAt as Date).getTime(), expiry);
    assert.equal(await tasks.renew({ ...leased, token: 'stale' }, 2000), false);
    const unchanged = await M.findById(leased.taskId).lean();
    assert.ok(unchanged);
    assert.equal((unchanged.leaseExpiresAt as Date).getTime(), expiry);
    assert.equal((unchanged.availableAt as Date).getTime(), expiry);
  });
});

describe('Consumer with exhausted Mongo leases', () => {
  test('a crash-looped task dies exactly once with a dead-letter event and no handler call', async () => {
    const inserted = await insert({
      status: 'processing',
      leaseExpiresAt: past(),
      attempts: 3,
    });
    const rec = await consumeOne(async () => {
      assert.fail('a task above maxAttempts must never reach the handler');
    });
    const dead = await M.find({ status: 'dead' }).lean();
    assert.equal(dead.length, 1);
    assert.equal(String(dead[0]._id), String(inserted._id));
    assert.equal(dead[0].attempts, 4);
    assert.match(String(dead[0].error), /exceeded maxAttempts/);
    assert.equal(rec.dead.length, 1);
    assert.equal(
      (rec.dead[0][1] as { code?: string }).code,
      'RESIZE_TASK_MAX_ATTEMPTS',
    );
    const task = rec.dead[0][0];
    assert.ok(task.mediaId);
    assert.equal('fileId' in task, false);
    const consumer = startConsumer(
      async () => {
        assert.fail('a dead task cannot be delivered again');
      },
      { onEvent: rec.onEvent },
    );
    await sleep(40);
    consumer.ctrl.abort();
    await consumer.done;
    assert.equal(rec.dead.length, 1);
  });

  test('does not touch a still-live processing lease even at maxAttempts', async () => {
    await insert({
      status: 'processing',
      leaseExpiresAt: new Date(Date.now() + 60_000),
      attempts: 3,
    });
    assert.equal(await tasks.claim('default', 300), null);
    assert.equal(await M.countDocuments({ status: 'dead' }), 0);
  });
});

describe('Consumer with MongoTaskQueue', () => {
  for (const reason of ['not retryable', 'last attempt'] as const) {
    test(`a ${reason} failure with added demand reports failed before the next delivery completes`, {
      timeout: 10_000,
    }, async () => {
      configureQueue(undefined, { maxAttempts: 1, leaseMs: 5_000 });
      const payload = request();
      const taskId = await addedTaskId(payload);
      const failure = new ResizeGenerateError({
        mediaId: payload.mediaId,
        failed: 1,
        requested: 1,
        retryable: reason !== 'not retryable',
      });
      const metrics = recordingMetrics();
      const reports: {
        event: string;
        status: unknown;
        attempts: unknown;
        error: unknown;
      }[] = [];
      const deliveries: LeasedTask[] = [];
      const errors: string[] = [];
      const warnings: string[] = [];
      const stop = new AbortController();
      const timeout = setTimeout(() => stop.abort(), 5_000);
      try {
        await consume(tasks, {
          queue: 'default',
          signal: stop.signal,
          logger: {
            info() {},
            warn: (line) => warnings.push(String(line)),
            error: (line) => errors.push(String(line)),
          },
          metricsOf: () => metrics,
          handle: async (task) => {
            deliveries.push(task);
            if (deliveries.length === 1) {
              await tasks.add({
                ...payload,
                previews: [queueVariant('large')],
              });
              throw failure;
            }
          },
          onEvent: async (event, _task, error) => {
            const row = await M.findById(taskId).lean();
            reports.push({
              event,
              status: row?.status,
              attempts: row?.attempts,
              error,
            });
            if (event === 'completed') {
              stop.abort();
            }
          },
        });
      } finally {
        clearTimeout(timeout);
        stop.abort();
      }
      assert.deepEqual(reports, [
        { event: 'failed', status: 'pending', attempts: 0, error: failure },
        {
          event: 'completed',
          status: 'completed',
          attempts: 1,
          error: undefined,
        },
      ]);
      assert.deepEqual(
        deliveries.map((task) => task.attempts),
        [1, 1],
      );
      assert.equal(deliveries[1].previews.length, 2);
      assert.deepEqual(
        metrics.calls
          .filter((call) => call.name === 'resize.task')
          .map((call) => call.labels.outcome),
        ['failed', 'completed'],
      );
      assert.equal(errors.length, 0);
      assert.ok(
        warnings.some((line) => line.includes('additional demand is queued')),
      );
      const row = await M.findById(taskId).lean();
      assert.equal(row?.deadAt, undefined);
      assert.equal(row?.cooldownUntil, undefined);
    });
  }
  test('add, claim, handle, and complete report the completed task', async () => {
    const payload = request({ pipeline: 'photo' });
    const taskId = await addedTaskId(payload);
    const seen: { mediaId: string; taskId: string }[] = [];
    const rec = await consumeOne(async (task) => {
      seen.push({ mediaId: task.mediaId, taskId: task.taskId });
    });
    assert.deepEqual(seen, [{ mediaId: payload.mediaId, taskId }]);
    assert.equal((await M.findById(taskId).lean())?.status, 'completed');
    assert.equal(rec.completed.length, 1);
  });

  test('graceful stop waits for an in-flight handler to finish', {
    timeout: 10_000,
  }, async () => {
    const taskId = await addedTaskId(
      request({
        previews: [queueVariant('thumb', 'jpeg')],
      }),
    );
    const rec = makeEvents();
    let started = false;
    const { gate, releaseGate } = makeGate();
    const consumer = startConsumer(
      async () => {
        started = true;
        await gate;
      },
      { onEvent: rec.onEvent },
    );
    await waitFor(() => started);
    consumer.ctrl.abort();
    releaseGate();
    await consumer.done;
    assert.equal((await M.findById(taskId).lean())?.status, 'completed');
    assert.equal(rec.completed.length, 1);
  });

  test('a hung handler times out, fails, and leaves the worker responsive', {
    timeout: 10_000,
  }, async () => {
    configureQueue(undefined, { taskTimeoutMs: 40 });
    const taskId = await addedTaskId(
      request({
        previews: [queueVariant('thumb', 'jpeg')],
      }),
    );
    const { gate, releaseGate } = makeGate();
    const rec = makeEvents();
    const consumer = startConsumer(
      async () => {
        await gate;
      },
      {
        onEvent: (event, task, error) => {
          rec.onEvent(event, task, error);
          consumer.ctrl.abort();
        },
      },
    );
    await consumer.done;
    releaseGate();
    assert.equal(rec.failed.length, 1);
    assert.equal(rec.completed.length, 0);
    assert.equal(
      (rec.failed[0][1] as { code: string }).code,
      'RESIZE_TASK_TIMEOUT',
    );
    assert.equal((await M.findById(taskId).lean())?.status, 'pending');
  });

  test('a rejecting claim is logged and the loop survives to process the next task', async () => {
    const { errors } = configureQueue();
    const realClaim = tasks.claim.bind(tasks);
    let claimCalls = 0;
    tasks.claim = async (queue, leaseMs) => {
      claimCalls += 1;
      if (claimCalls === 1) {
        throw new Error('transient mongo blip');
      }
      return realClaim(queue, leaseMs);
    };
    const taskId = await addedTaskId(request());
    const rec = await consumeOne(async () => {});
    assert.ok(claimCalls >= 2);
    assert.ok(errors.length >= 1);
    assert.equal(rec.completed.length, 1);
    assert.equal((await M.findById(taskId).lean())?.status, 'completed');
  });

  test('worker-wide shutdown aborts the in-flight task signal', {
    timeout: 10_000,
  }, async () => {
    await tasks.add(request());
    let capturedSignal: AbortSignal | undefined;
    const { gate, releaseGate } = makeGate();
    const consumer = startConsumer(async (_task, opts) => {
      capturedSignal = opts.signal;
      await gate;
    });
    await waitFor(() => capturedSignal !== undefined);
    assert.equal(capturedSignal?.aborted, false);
    consumer.ctrl.abort();
    await waitFor(() => capturedSignal?.aborted === true);
    releaseGate();
    await consumer.done;
  });

  for (const prior of [0, 2]) {
    test(`a shutdown mid-task releases the task without counting it (${prior} earlier attempts of 3)`, {
      timeout: 10_000,
    }, async () => {
      const inserted = await insert({ attempts: prior });
      const rec = makeEvents();
      let started = false;
      const consumer = startConsumer(
        // Like the worker: on abort it skips the remaining variants and rejects as incomplete.
        (task, { signal }) =>
          new Promise<void>((_resolve, reject) => {
            started = true;
            signal.addEventListener(
              'abort',
              () =>
                reject(
                  new ResizeGenerateError({
                    mediaId: task.mediaId,
                    failed: 1,
                    requested: 1,
                    code: 'RESIZE_WORKER_INCOMPLETE',
                  }),
                ),
              { once: true },
            );
          }),
        { onEvent: rec.onEvent },
      );
      await waitFor(() => started);
      consumer.ctrl.abort();
      await consumer.done;
      const row = await M.findById(inserted._id).lean();
      assert.equal(row?.status, 'pending');
      assert.equal(row?.attempts, prior);
      assert.equal(row?.leaseToken, null);
      assert.equal(row?.deadAt, undefined);
      assert.equal(row?.error, undefined);
      assert.deepEqual(
        [rec.completed.length, rec.failed.length, rec.dead.length],
        [0, 0, 0],
      );
      // The next worker takes it at once, as the same attempt.
      const next = await tasks.claim('default', 300);
      assert.equal(next?.taskId, String(inserted._id));
      assert.equal(next?.attempts, prior + 1);
    });
  }

  test('an idle worker stops promptly when its signal aborts', async () => {
    configureQueue(undefined, { idlePollMs: 10_000 });
    const consumer = startConsumer(async () => {});
    await sleep(30);
    const before = Date.now();
    consumer.ctrl.abort();
    await consumer.done;
    assert.ok(Date.now() - before < 1000, 'abort wakes an idle poll');
  });

  test('heartbeat renews a real Mongo lease and prevents another claimant taking it', {
    timeout: 10_000,
  }, async () => {
    configureQueue(undefined, { leaseMs: 100 });
    const taskId = await addedTaskId(request());
    const rec = makeEvents();
    const { gate, releaseGate } = makeGate();
    let started = false;
    const consumer = startConsumer(
      async () => {
        started = true;
        await gate;
      },
      { onEvent: rec.onEvent },
    );
    await waitFor(() => started);
    const initialRow = await M.findById(taskId).lean();
    assert.ok(initialRow);
    const initial = initialRow.leaseExpiresAt as Date;
    await waitFor(async () => {
      const row = await M.findById(taskId).lean();
      assert.ok(row);
      return (row.leaseExpiresAt as Date).getTime() > initial.getTime();
    });
    // Three lease periods later the heartbeat must still hold it (not just its first renewal).
    await sleep(300);
    assert.equal(await tasks.claim('default', 100), null);
    consumer.ctrl.abort();
    releaseGate();
    await consumer.done;
    assert.equal(rec.completed.length, 1);
  });

  test('heartbeat lease loss aborts the handler and fences its completion event', {
    timeout: 10_000,
  }, async () => {
    configureQueue(undefined, { leaseMs: 100 });
    const taskId = await addedTaskId(request());
    let capturedSignal: AbortSignal | undefined;
    const { gate, releaseGate } = makeGate();
    const rec = makeEvents();
    const consumer = startConsumer(
      async (_task, opts) => {
        capturedSignal = opts.signal;
        await gate;
      },
      { onEvent: rec.onEvent },
    );
    await waitFor(() => capturedSignal !== undefined);
    await M.updateOne(
      { _id: taskId },
      { $set: { leaseToken: 'new-worker-token' } },
    );
    await waitFor(() => capturedSignal?.aborted === true);
    consumer.ctrl.abort();
    releaseGate();
    await consumer.done;
    assert.equal((await M.findById(taskId).lean())?.status, 'processing');
    assert.equal(rec.completed.length, 0);
    assert.equal(rec.failed.length, 0);
    assert.equal(rec.dead.length, 0);
  });
});
