import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { SQSClient } from '@aws-sdk/client-sqs';
import { defaultQueueOptions } from '../config/resize.ts';
import type { QueueEntry } from '../contracts/drivers.ts';
import type {
  ClaimedTask,
  LeasedTask,
  NewTask,
  TaskEventHandler,
} from '../contracts/taskQueue.ts';
import { ResizeSetupError } from '../errors.ts';
import { resolveQueueEntries } from '../factory/queues.ts';
import { gateKey } from '../lockKeys.ts';
import { Resizer, resetResizerForTests } from '../resizer.ts';
import { consume } from '../testHelpers/consume.ts';
import { clockLocks, fakeMedia, memoryLocks } from '../testHelpers/fakes.ts';
import { makeImageConfig } from '../testHelpers/resizeConfig.ts';
import { timingOf } from '../timing.ts';
import type {
  MissingPreview,
  QueueTimingOptions,
  SqsQueueConfig,
} from '../types.d.ts';
import { SqsTaskQueue } from './sqs.ts';

// No live AWS or test-only driver seam: the public `client` option accepts this recording fake.
// Route real SDK command classes by constructor name and supply canned outputs/errors.
type CommandName =
  | 'SendMessageCommand'
  | 'ReceiveMessageCommand'
  | 'DeleteMessageCommand'
  | 'ChangeMessageVisibilityCommand';
interface FakeCommand {
  input: Record<string, unknown>;
  constructor: { name: string };
}
interface FakeMessage {
  MessageId?: string;
  Body?: string;
  ReceiptHandle?: string;
  Attributes?: { ApproximateReceiveCount?: string };
}
function makeFakeSqsClient(
  opts: {
    messageId?: string;
    message?: FakeMessage;
    outputs?: Partial<Record<CommandName, (Record<string, unknown> | Error)[]>>;
  } = {},
) {
  const commands: FakeCommand[] = [];
  const sent: FakeCommand[] = [];
  const deletes: Record<string, unknown>[] = [];
  const changeVis: Record<string, unknown>[] = [];
  const receiveParams: Record<string, unknown>[] = [];
  const receiveOptions: { abortSignal?: AbortSignal }[] = [];
  const outputs = Object.fromEntries(
    Object.entries(opts.outputs ?? {}).map(([name, values]) => [
      name,
      [...values],
    ]),
  );
  let delivered = false;
  const client = {
    async send(
      command: FakeCommand,
      options: { abortSignal?: AbortSignal } = {},
    ) {
      const name = command.constructor.name;
      commands.push(command);
      switch (name) {
        case 'ReceiveMessageCommand':
          receiveParams.push(command.input);
          receiveOptions.push(options);
          break;
        case 'DeleteMessageCommand':
          deletes.push(command.input);
          break;
        case 'ChangeMessageVisibilityCommand':
          changeVis.push(command.input);
          break;
        case 'SendMessageCommand':
          sent.push(command);
          break;
        default:
          throw new Error(`unexpected SQS command ${name}`);
      }
      const output = outputs[name]?.shift();
      if (output instanceof Error) {
        throw output;
      }
      if (output !== undefined) {
        return output;
      }
      if (name === 'ReceiveMessageCommand' && opts.message && !delivered) {
        delivered = true;
        return { Messages: [opts.message] };
      }
      return name === 'SendMessageCommand' ? { MessageId: opts.messageId } : {};
    },
  } as unknown as SQSClient;
  return {
    client,
    commands,
    sent,
    deletes,
    changeVis,
    receiveParams,
    receiveOptions,
  };
}
const variant = (over: Partial<MissingPreview> = {}): MissingPreview => ({
  profile: 'thumb',
  sizeKey: '@thumb',
  format: 'jpeg',
  recipe: 'thumb-v1',
  sourceRevision: 'source-1',
  generation: '0:0',
  ...over,
});
const newTask = (over: Partial<NewTask> = {}): NewTask => ({
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'photo',
  previews: [variant()],
  ...over,
});
const message = (over: Partial<FakeMessage> = {}): FakeMessage => ({
  MessageId: 'mid',
  ReceiptHandle: 'rh',
  Attributes: { ApproximateReceiveCount: '1' },
  Body: JSON.stringify({
    mediaId: 'm1',
    pipeline: 'photo',
    previews: [variant()],
  }),
  ...over,
});
const claimedTask = (over: Partial<ClaimedTask> = {}): ClaimedTask => ({
  taskId: 'mid',
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'photo',
  previews: [variant()],
  token: JSON.stringify(['q', 'rh']),
  attempts: 1,
  ...over,
});
function recordingLogger() {
  const errors: unknown[][] = [];
  const logger = {
    info() {},
    warn() {},
    error(...args: unknown[]) {
      errors.push(args);
    },
  };
  return { errors, logger };
}
interface Recorder {
  completed: { task: LeasedTask }[];
  failed: { task: LeasedTask; err: unknown }[];
  deadLettered: { task: LeasedTask; err: unknown }[];
  onEvent: TaskEventHandler;
}
function makeEvents(): Recorder {
  const rec: Recorder = {
    completed: [],
    failed: [],
    deadLettered: [],
    onEvent: () => {},
  };
  rec.onEvent = (event, task, error) => {
    if (event === 'completed') {
      rec.completed.push({ task });
    } else {
      rec[event].push({ task, err: error });
    }
  };
  return rec;
}
const BULK_URL = 'https://q/bulk';
const DEAD_URL = 'https://q/dead';
const fastTiming: Partial<QueueTimingOptions> = {
  idlePollMs: 1,
  retryBackoffMs: { base: 1000, max: 1000 },
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForReal(pred: () => boolean) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > 2000) {
      throw new Error('waitForReal timed out');
    }
    await sleep(5);
  }
}
afterEach(resetResizerForTests);

describe('SqsTaskQueue.add', () => {
  test('sends the default queue to opts.queueUrl with the task JSON body and returns MessageId', async () => {
    const { client, sent } = makeFakeSqsClient({ messageId: 'mid-1' });
    const tasks = new SqsTaskQueue({
      queueUrl: 'https://q/url',
      region: 'us-east-1',
      queues: { bulk: BULK_URL },
      client,
    });
    const res = await tasks.add(newTask());
    assert.deepEqual(res, { status: 'added', taskId: 'mid-1' });
    assert.equal(sent[0].input.QueueUrl, 'https://q/url');
    assert.deepEqual(JSON.parse(String(sent[0].input.MessageBody)), {
      resizer: 'default',
      queue: 'default',
      mediaId: 'm1',
      pipeline: 'photo',
      previews: [variant()],
    });
  });
  test('a named queue is sent to its URL from `queues`, and the body names resizer and queue', async () => {
    const { client, sent } = makeFakeSqsClient({ messageId: 'mid-2' });
    const tasks = new SqsTaskQueue({
      queueUrl: 'https://q/url',
      queues: { bulk: BULK_URL },
      client,
    });
    await tasks.add(newTask({ resizer: 'listings', queue: 'bulk' }));
    assert.equal(sent[0].input.QueueUrl, BULK_URL);
    const body = JSON.parse(String(sent[0].input.MessageBody));
    assert.equal(body.resizer, 'listings');
    assert.equal(body.queue, 'bulk');
  });
  test('an unknown queue rejects with RESIZE_SQS_QUEUE_UNKNOWN and sends nothing', async () => {
    const { client, sent } = makeFakeSqsClient({ messageId: 'unused' });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    await assert.rejects(
      () => tasks.add(newTask({ queue: 'bulk' })),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_SQS_QUEUE_UNKNOWN' &&
        err.message.includes("'bulk'"),
    );
    assert.equal(sent.length, 0);
  });
  test('reports unconfirmed when the send response has no MessageId', async () => {
    const { client } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    assert.deepEqual(await tasks.add(newTask()), { status: 'unconfirmed' });
  });
  test('profile ensure accepts a successful SQS MessageId receipt; the message carries the gate lock owner', async () => {
    const { client, sent } = makeFakeSqsClient({ messageId: 'mid-strict' });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const resizer = new Resizer({
      profiles: {
        thumb: {
          geometry: { mode: 'cover', width: 300, height: 300 },
          formats: ['jpeg'],
        },
      },
      config: makeImageConfig(),
      storage: {
        download: async () => Buffer.alloc(0),
        upload: async ({ key }) => ({ key }),
        publicUrl: () => '',
      },
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
    });
    const { demand: result } = await resizer.readAndQueue(
      {
        id: 'm1',
        original: {
          storageRef: { key: 'original.jpg' },
          sourceRevision: 'source-1',
          format: 'jpeg',
          width: 640,
          height: 480,
        },
        previews: [],
      },
      ['thumb'],
    );
    assert.equal(result[0].status, 'accepted');
    if (result[0].status === 'accepted') {
      assert.equal(result[0].taskId, 'mid-strict');
    }
    assert.match(
      JSON.parse(String(sent[0].input.MessageBody)).gateOwner,
      /^[0-9a-f]{32}$/,
    );
  });
  test('profile ensure with a held gate lock is RESIZE_ENQUEUE_LOCK_CONTENDED and sends nothing (SQS has no lookup)', async () => {
    const { client, sent } = makeFakeSqsClient({ messageId: 'unused' });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const resizer = new Resizer({
      profiles: {
        thumb: {
          geometry: { mode: 'cover', width: 300, height: 300 },
          formats: ['jpeg'],
        },
      },
      config: makeImageConfig(),
      storage: {
        download: async () => Buffer.alloc(0),
        upload: async ({ key }) => ({ key }),
        publicUrl: () => '',
      },
      media: fakeMedia(),
      locks: {
        acquire: async () => false,
        extend: async () => false,
        release: async () => false,
      },
      tasks,
    });
    const { demand: result } = await resizer.readAndQueue(
      {
        id: 'm1',
        original: {
          storageRef: { key: 'original.jpg' },
          sourceRevision: 'source-1',
          format: 'jpeg',
          width: 640,
          height: 480,
        },
        previews: [],
      },
      ['thumb'],
    );
    assert.equal(result[0].status, 'unconfirmed');
    if (result[0].status === 'unconfirmed') {
      assert.equal(result[0].reason, 'RESIZE_ENQUEUE_LOCK_CONTENDED');
      assert.equal(result[0].retryable, true);
    }
    assert.equal(sent.length, 0);
  });
  test('add sends gateOwner in the body and claim returns it; the dead-letter body leaves it out', async () => {
    const { client, sent } = makeFakeSqsClient({ messageId: 'mid-g' });
    const producer = new SqsTaskQueue({ queueUrl: 'q', client });
    await producer.add(newTask({ gateOwner: 'g1' }));
    const body = String(sent[0].input.MessageBody);
    assert.equal(JSON.parse(body).gateOwner, 'g1');
    // The worker receives the body that add sent.
    const { client: received, sent: deadSent } = makeFakeSqsClient({
      message: message({ Body: body }),
    });
    const consumer = new SqsTaskQueue({
      queueUrl: 'q',
      client: received,
      deadLetterQueueUrl: DEAD_URL,
    });
    const claimed = await consumer.claim('default', 60_000);
    assert.ok(claimed);
    assert.equal(claimed.gateOwner, 'g1');
    assert.equal(await consumer.fail(claimed, 'dead', 'x'), true);
    assert.equal(deadSent[0].input.QueueUrl, DEAD_URL);
    const deadBody = JSON.parse(String(deadSent[0].input.MessageBody));
    assert.equal('gateOwner' in deadBody, false);
  });
});

describe('SqsTaskQueue.claim', () => {
  test('a malformed message body is logged and left for SQS redelivery without calling the handler', async (t) => {
    // Malformed messages never become tasks, so claim logs them without task events.
    const { errors, logger } = recordingLogger();
    const { client, deletes } = makeFakeSqsClient({
      message: message({ Body: 'not json{{{' }),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      logger,
      timing: fastTiming,
    });
    const rec = makeEvents();
    let handlerCalls = 0;
    const ctrl = new AbortController();
    const loop = consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      handle: async () => {
        handlerCalls += 1;
      },
      onEvent: rec.onEvent,
      logger,
    });
    t.after(async () => {
      ctrl.abort();
      await loop;
    });
    await waitForReal(() => errors.length >= 1);
    assert.equal(handlerCalls, 0);
    assert.deepEqual(rec.completed, []);
    assert.deepEqual(rec.failed, []);
    assert.deepEqual(rec.deadLettered, []);
    assert.equal(deletes.length, 0);
    assert.match(String(errors[0][0]), /malformed task body.*mid/);
  });
  test('uses the lease as visibility timeout, including the default queue timing', async () => {
    const { client, receiveParams } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      timing: { leaseMs: 30_000 },
    });
    await tasks.claim('default', timingOf(tasks, 'default').leaseMs);
    assert.equal(receiveParams[0].VisibilityTimeout, 30);
    const { client: client2, receiveParams: receiveParams2 } =
      makeFakeSqsClient();
    const defaults = new SqsTaskQueue({ queueUrl: 'q', client: client2 });
    await defaults.claim('default', timingOf(defaults, 'default').leaseMs);
    assert.equal(receiveParams2[0].VisibilityTimeout, 60);
  });
  test('a named queue is consumed from its URL in `queues`', async () => {
    const { client, receiveParams } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      queues: { bulk: BULK_URL },
      client,
    });
    await tasks.claim('bulk', 60_000);
    assert.equal(receiveParams[0].QueueUrl, BULK_URL);
  });
  test('an unknown queue rejects with RESIZE_SQS_QUEUE_UNKNOWN before polling', async () => {
    const { client, receiveParams } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    await assert.rejects(
      () => tasks.claim('bulk', 60_000),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_SQS_QUEUE_UNKNOWN',
    );
    assert.equal(receiveParams.length, 0);
  });
  test('a body naming resizer and queue becomes the claimed task with its receipt and attempt count', async () => {
    const { client, receiveParams, receiveOptions } = makeFakeSqsClient({
      message: message({
        Body: JSON.stringify({
          resizer: 'listings',
          queue: 'bulk',
          mediaId: 'm1',
          pipeline: 'photo',
          previews: [variant()],
        }),
        Attributes: { ApproximateReceiveCount: '3' },
      }),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      queues: { bulk: BULK_URL },
      client,
      waitTimeSeconds: 7,
    });
    const ctrl = new AbortController();
    const task = await tasks.claim('bulk', 1250, ctrl.signal);
    assert.deepEqual(
      task,
      claimedTask({
        resizer: 'listings',
        queue: 'bulk',
        token: JSON.stringify([BULK_URL, 'rh']),
        attempts: 3,
      }),
    );
    assert.deepEqual(receiveParams[0], {
      QueueUrl: BULK_URL,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: 7,
      VisibilityTimeout: 2,
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    });
    assert.equal(receiveOptions[0].abortSignal, ctrl.signal);
  });
  test('a body without resizer/queue reads as the default Resizer on the consumed queue', async () => {
    const { client } = makeFakeSqsClient({ message: message() });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      queues: { bulk: BULK_URL },
      client,
    });
    const task = await tasks.claim('bulk', 60_000);
    assert.ok(task);
    assert.equal(task.resizer, 'default');
    assert.equal(task.queue, 'bulk');
    assert.equal(task.attempts, 1);
  });
  test('no ApproximateReceiveCount (a client before 3.572) reads as attempt 1 and warns once', async () => {
    const bare = { ...message(), Attributes: undefined };
    const { client } = makeFakeSqsClient({
      outputs: {
        ReceiveMessageCommand: [{ Messages: [bare] }, { Messages: [bare] }],
      },
    });
    const warnings: unknown[][] = [];
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      logger: {
        info() {},
        warn: (...args: unknown[]) => warnings.push(args),
        error() {},
      },
    });
    assert.equal((await tasks.claim('default', 60_000))?.attempts, 1);
    assert.equal((await tasks.claim('default', 60_000))?.attempts, 1);
    assert.equal(warnings.length, 1);
    assert.match(
      String(warnings[0][0]),
      /never dead-lettered.*client-sqs >= 3\.572/,
    );
  });
  test('long-polls 10 seconds by default, and the queue named in the body wins', async () => {
    const { client, receiveParams } = makeFakeSqsClient({
      message: message({
        Body: JSON.stringify({
          resizer: 'listings',
          queue: 'bulk',
          mediaId: 'm1',
          pipeline: 'photo',
          previews: [variant()],
        }),
      }),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      queues: { bulk: BULK_URL },
      client,
    });
    const task = await tasks.claim('default', 60_000);
    assert.equal(receiveParams[0].WaitTimeSeconds, 10);
    assert.equal(receiveParams[0].QueueUrl, 'q');
    assert.equal(task?.queue, 'bulk');
  });
  test('empty receives and messages without a receipt handle return null', async () => {
    const { client } = makeFakeSqsClient({
      message: message({ ReceiptHandle: undefined }),
    });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    assert.equal(await tasks.claim('default', 60_000), null);
    assert.equal(await tasks.claim('default', 60_000), null);
  });
  test('a missing MessageId falls back to the receipt handle', async () => {
    const { client } = makeFakeSqsClient({
      message: message({ MessageId: undefined }),
    });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const task = await tasks.claim('default', 60_000);
    assert.ok(task);
    assert.equal(task.taskId, 'rh');
  });
  test('malformed task bodies go to the configured dead-letter queue before deletion', async () => {
    for (const body of ['not json{{{', JSON.stringify({ mediaId: 'm1' })]) {
      const { client, commands, sent, deletes } = makeFakeSqsClient({
        message: message({ Body: body }),
      });
      const { logger } = recordingLogger();
      const tasks = new SqsTaskQueue({
        queueUrl: 'q',
        client,
        logger,
        deadLetterQueueUrl: DEAD_URL,
      });
      assert.equal(await tasks.claim('default', 60_000), null);
      assert.deepEqual(
        commands.map((cmd) => cmd.constructor.name),
        ['ReceiveMessageCommand', 'SendMessageCommand', 'DeleteMessageCommand'],
      );
      assert.deepEqual(sent[0].input, {
        QueueUrl: DEAD_URL,
        MessageBody: body,
      });
      assert.deepEqual(deletes[0], { QueueUrl: 'q', ReceiptHandle: 'rh' });
    }
  });
  test('a body without gateOwner (queued before the gate) is claimed without one', async () => {
    // A gateOwner that is not a string is not copied either.
    for (const extra of [{}, { gateOwner: 42 }]) {
      const { client } = makeFakeSqsClient({
        message: message({
          Body: JSON.stringify({
            mediaId: 'm1',
            pipeline: 'photo',
            previews: [variant()],
            ...extra,
          }),
        }),
      });
      const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
      const claimed = await tasks.claim('default', 60_000);
      assert.ok(claimed);
      assert.equal('gateOwner' in claimed, false);
    }
  });
  test('claim ignores a resizers filter: SQS cannot filter by Resizer', async () => {
    const { client } = makeFakeSqsClient({
      message: message({
        Body: JSON.stringify({
          resizer: 'other',
          mediaId: 'm1',
          pipeline: 'photo',
          previews: [variant()],
        }),
      }),
    });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const claimed = await tasks.claim('default', 60_000, undefined, {
      resizers: ['default'],
    });
    assert.equal(claimed?.resizer, 'other');
  });
  test('SqsTaskQueue declares neither gatesByTask nor claimFilters', () => {
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client: makeFakeSqsClient().client,
    });
    assert.equal(tasks.gatesByTask, undefined);
    assert.equal(tasks.claimFilters, undefined);
  });
});

describe('SqsTaskQueue lease operations', () => {
  test('renew and complete use the queue URL and receipt in the token', async () => {
    const { client, changeVis, deletes } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const task = claimedTask({
      queue: 'bulk',
      token: JSON.stringify([BULK_URL, 'bulk-rh']),
    });
    assert.equal(await tasks.renew(task, 1250), true);
    assert.deepEqual(changeVis[0], {
      QueueUrl: BULK_URL,
      ReceiptHandle: 'bulk-rh',
      VisibilityTimeout: 2,
    });
    assert.equal(await tasks.complete(task), true);
    assert.deepEqual(deletes[0], {
      QueueUrl: BULK_URL,
      ReceiptHandle: 'bulk-rh',
    });
  });
  test('retry changes visibility to the retry delay without deleting the message', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const { client, changeVis, deletes } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    for (const [delayMs, visibility] of [
      [1250, 2],
      [-1000, 0],
      [43_200_001, 43_200],
    ]) {
      assert.equal(
        await tasks.fail(
          claimedTask(),
          { retryAt: new Date(Date.now() + delayMs) },
          'retry',
        ),
        true,
      );
      assert.deepEqual(changeVis.at(-1), {
        QueueUrl: 'q',
        ReceiptHandle: 'rh',
        VisibilityTimeout: visibility,
      });
    }
    assert.equal(deletes.length, 0);
  });
  test('release makes the message visible again at once, without deleting it', async () => {
    const { client, changeVis, deletes } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const task = claimedTask({
      queue: 'bulk',
      token: JSON.stringify([BULK_URL, 'bulk-rh']),
    });
    assert.equal(await tasks.release(task), true);
    assert.deepEqual(changeVis, [
      { QueueUrl: BULK_URL, ReceiptHandle: 'bulk-rh', VisibilityTimeout: 0 },
    ]);
    assert.equal(deletes.length, 0);
  });
  test('a dead task is sent with its error and attempt count before deletion', async () => {
    const { client, commands, sent, deletes } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      deadLetterQueueUrl: DEAD_URL,
    });
    assert.equal(
      await tasks.fail(claimedTask({ attempts: 5 }), 'dead', 'handler boom'),
      true,
    );
    assert.deepEqual(
      commands.map((cmd) => cmd.constructor.name),
      ['SendMessageCommand', 'DeleteMessageCommand'],
    );
    assert.equal(sent[0].input.QueueUrl, DEAD_URL);
    assert.deepEqual(JSON.parse(String(sent[0].input.MessageBody)), {
      resizer: 'default',
      queue: 'default',
      mediaId: 'm1',
      pipeline: 'photo',
      previews: [variant()],
      attempts: 5,
      error: 'handler boom',
    });
    assert.deepEqual(deletes[0], { QueueUrl: 'q', ReceiptHandle: 'rh' });
  });
  test('a dead task whose lease was lost keeps its dead-letter copy and reports false', async () => {
    const { client, sent, deletes } = makeFakeSqsClient({
      outputs: {
        DeleteMessageCommand: [
          Object.assign(new Error('lease lost'), {
            name: 'ReceiptHandleIsInvalid',
          }),
        ],
      },
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      deadLetterQueueUrl: DEAD_URL,
    });
    assert.equal(
      await tasks.fail(claimedTask(), 'dead', 'handler boom'),
      false,
    );
    // copied before the delete: a duplicate in the dead-letter queue, never a lost task
    assert.equal(sent.length, 1);
    assert.equal(sent[0].input.QueueUrl, DEAD_URL);
    assert.equal(deletes.length, 1);
  });
  test('a dead task without a dead-letter queue is logged and deleted', async () => {
    const { client, deletes, sent } = makeFakeSqsClient();
    const { logger, errors } = recordingLogger();
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client, logger });
    assert.equal(await tasks.fail(claimedTask(), 'dead', 'handler boom'), true);
    assert.equal(sent.length, 0);
    assert.equal(deletes.length, 1);
    assert.match(
      String(errors[0][0]),
      /mid is dead.*no deadLetterQueueUrl.*handler boom/,
    );
  });
  test('lost receipt errors report false for renew, complete, fail, and release', async () => {
    for (const name of [
      'ReceiptHandleIsInvalid',
      'MessageNotInflight',
      'InvalidParameterValue',
    ]) {
      for (const operation of [
        'renew',
        'complete',
        'retry',
        'dead',
        'release',
      ]) {
        const command =
          operation === 'renew' ||
          operation === 'retry' ||
          operation === 'release'
            ? 'ChangeMessageVisibilityCommand'
            : 'DeleteMessageCommand';
        const { client } = makeFakeSqsClient({
          outputs: {
            [command]: [Object.assign(new Error('lease lost'), { name })],
          },
        });
        const { logger } = recordingLogger();
        const tasks = new SqsTaskQueue({ queueUrl: 'q', client, logger });
        const task = claimedTask();
        const held =
          operation === 'renew'
            ? await tasks.renew(task, 60_000)
            : operation === 'complete'
              ? await tasks.complete(task)
              : operation === 'release'
                ? await tasks.release(task)
                : await tasks.fail(
                    task,
                    operation === 'dead' ? 'dead' : { retryAt: new Date() },
                    'failed',
                  );
        assert.equal(held, false, `${operation}: ${name}`);
      }
    }
  });
  test('operational errors propagate and a failed dead-letter send leaves the message undeleted', async () => {
    const boom = new Error('AWS unavailable');
    const { client, deletes } = makeFakeSqsClient({
      outputs: {
        ChangeMessageVisibilityCommand: [boom, boom],
        DeleteMessageCommand: [boom],
        SendMessageCommand: [boom],
      },
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      deadLetterQueueUrl: DEAD_URL,
    });
    await assert.rejects(
      () => tasks.renew(claimedTask(), 60_000),
      (err) => err === boom,
    );
    await assert.rejects(
      () => tasks.complete(claimedTask()),
      (err) => err === boom,
    );
    await assert.rejects(
      () => tasks.fail(claimedTask(), { retryAt: new Date() }, 'failed'),
      (err) => err === boom,
    );
    await assert.rejects(
      () => tasks.fail(claimedTask(), 'dead', 'failed'),
      (err) => err === boom,
    );
    assert.equal(deletes.length, 1); // Only the attempted complete, before the dead-letter failure.
  });
});

describe('Consumer with SqsTaskQueue', () => {
  test('a resolving handler reports completed and deletes the receipt handle', async () => {
    const { client, deletes } = makeFakeSqsClient({
      message: message({ ReceiptHandle: 'rh-1' }),
    });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const rec = makeEvents();
    const seen: LeasedTask[] = [];
    const ctrl = new AbortController();
    let deletesAtEvent = 0;
    await consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      handle: async (task) => {
        seen.push(task);
      },
      onEvent: async (event, task, error) => {
        deletesAtEvent = deletes.length;
        await rec.onEvent(event, task, error);
        ctrl.abort();
      },
    });
    assert.deepEqual(deletes[0], { QueueUrl: 'q', ReceiptHandle: 'rh-1' });
    assert.equal(deletesAtEvent, 1); // The event follows confirmed completion.
    assert.equal(rec.completed.length, 1);
    assert.deepEqual(seen, [rec.completed[0].task]);
    assert.deepEqual(seen[0], {
      taskId: 'mid',
      resizer: 'default',
      queue: 'default',
      mediaId: 'm1',
      pipeline: 'photo',
      previews: [variant()],
      attempts: 1,
    });
  });
  test('a throwing handler reports failed with the original error and schedules redelivery without deletion', async () => {
    const { client, deletes, changeVis } = makeFakeSqsClient({
      message: message(),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      timing: fastTiming,
    });
    const rec = makeEvents();
    const boom = new Error('handler boom');
    const ctrl = new AbortController();
    await consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      logger: recordingLogger().logger,
      handle: async () => {
        throw boom;
      },
      onEvent: async (event, task, error) => {
        await rec.onEvent(event, task, error);
        ctrl.abort();
      },
    });
    assert.equal(rec.failed[0].err, boom);
    assert.equal(rec.completed.length, 0);
    assert.equal(deletes.length, 0);
    assert.deepEqual(changeVis[0], {
      QueueUrl: 'q',
      ReceiptHandle: 'rh',
      VisibilityTimeout: 1,
    });
  });
  test('recurring claim errors are logged every time and the core keeps polling', async () => {
    const boom1 = new Error('poll fail 1');
    const boom2 = new Error('poll fail 2');
    const { client, receiveParams } = makeFakeSqsClient({
      outputs: { ReceiveMessageCommand: [boom1, boom2] },
    });
    const { errors, logger } = recordingLogger();
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      timing: fastTiming,
    });
    const ctrl = new AbortController();
    await consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      handle: async () => {},
      logger: {
        ...logger,
        error: (...args) => {
          logger.error(...args);
          if (errors.length === 2) {
            ctrl.abort();
          }
        },
      },
    });
    assert.equal(receiveParams.length, 2);
    assert.deepEqual(
      errors.map((entry) => entry[1]),
      [boom1, boom2],
    );
    assert.ok(
      errors.every((entry) =>
        String(entry[0]).includes('claiming a task failed'),
      ),
    );
  });
  test('aborting the signal stops polling and resolves Consumer.run', async (t) => {
    const { client, receiveParams, receiveOptions } = makeFakeSqsClient();
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      timing: fastTiming,
    });
    const ctrl = new AbortController();
    const loop = consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      handle: async () => {},
    });
    t.after(async () => {
      ctrl.abort();
      await loop;
    });
    await waitForReal(() => receiveParams.length >= 1);
    ctrl.abort();
    await loop;
    const polls = receiveParams.length;
    await sleep(5);
    assert.equal(receiveParams.length, polls);
    assert.equal(receiveOptions[0].abortSignal?.aborted, true);
  });
  test('the core heartbeat renews visibility at half the lease while processing', async (t) => {
    const { client, changeVis, deletes } = makeFakeSqsClient({
      message: message(),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      timing: { ...fastTiming, leaseMs: 20 },
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctrl = new AbortController();
    const loop = consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      handle: async () => {
        await gate;
      },
      onEvent: () => ctrl.abort(),
    });
    t.after(async () => {
      release();
      ctrl.abort();
      await loop;
    });
    await waitForReal(() => changeVis.length >= 1);
    assert.deepEqual(changeVis[0], {
      QueueUrl: 'q',
      ReceiptHandle: 'rh',
      VisibilityTimeout: 1,
    });
    release();
    await loop;
    assert.equal(deletes.length, 1);
    const renewals = changeVis.length;
    await sleep(20);
    assert.equal(changeVis.length, renewals);
  });
  test('a throwing completed observer is logged after the message is deleted', async () => {
    const { errors, logger } = recordingLogger();
    const { client, deletes } = makeFakeSqsClient({
      message: message({ ReceiptHandle: 'rh-ok' }),
    });
    const tasks = new SqsTaskQueue({ queueUrl: 'q', client });
    const ctrl = new AbortController();
    await consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      handle: async () => {},
      logger,
      onEvent: () => {
        ctrl.abort();
        throw new Error('observer bug');
      },
    });
    assert.equal(deletes[0].ReceiptHandle, 'rh-ok');
    assert.equal(errors[0][0], 'resize worker: completed event handler failed');
  });
  test('a throwing failed observer is logged and leaves the message scheduled for redelivery', async () => {
    const { errors, logger } = recordingLogger();
    const { client, deletes, changeVis } = makeFakeSqsClient({
      message: message(),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      timing: fastTiming,
    });
    let handlerCalls = 0;
    const ctrl = new AbortController();
    await consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      logger,
      handle: async () => {
        handlerCalls += 1;
        throw new Error('handler boom');
      },
      onEvent: async () => {
        ctrl.abort();
        throw new Error('observer bug');
      },
    });
    assert.equal(handlerCalls, 1);
    assert.equal(deletes.length, 0);
    assert.equal(changeVis.length, 1);
    assert.equal(errors[0][0], 'resize worker: failed event handler failed');
  });
  test('a shutdown mid-task makes the message visible at once, with no event and no delete', async () => {
    const { client, changeVis, deletes, sent } = makeFakeSqsClient({
      message: message({ Attributes: { ApproximateReceiveCount: '3' } }),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      deadLetterQueueUrl: DEAD_URL,
      timing: { ...fastTiming, maxAttempts: 3 },
    });
    const rec = makeEvents();
    const ctrl = new AbortController();
    await consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      logger: recordingLogger().logger,
      handle: (_task, { signal }) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error('stopped before the remaining variants')),
            { once: true },
          );
          ctrl.abort(); // SIGTERM while the task runs
        }),
      onEvent: rec.onEvent,
    });
    assert.deepEqual(changeVis, [
      { QueueUrl: 'q', ReceiptHandle: 'rh', VisibilityTimeout: 0 },
    ]);
    assert.equal(deletes.length, 0);
    assert.equal(sent.length, 0); // not dead-lettered on its last delivery
    assert.deepEqual(
      [rec.completed.length, rec.failed.length, rec.deadLettered.length],
      [0, 0, 0],
    );
  });
  test('an exhausted task reports deadLettered with the original error and is moved then deleted', async () => {
    const { client, sent, deletes, changeVis } = makeFakeSqsClient({
      message: message({ Attributes: { ApproximateReceiveCount: '3' } }),
    });
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      deadLetterQueueUrl: DEAD_URL,
      timing: { maxAttempts: 3 },
    });
    const rec = makeEvents();
    const boom = new Error('handler boom');
    const ctrl = new AbortController();
    await consume(tasks, {
      signal: ctrl.signal,
      queue: 'default',
      logger: recordingLogger().logger,
      handle: async () => {
        throw boom;
      },
      onEvent: async (event, task, error) => {
        await rec.onEvent(event, task, error);
        ctrl.abort();
      },
    });
    assert.equal(rec.deadLettered[0].err, boom);
    assert.equal(rec.failed.length, 0);
    assert.equal(sent[0].input.QueueUrl, DEAD_URL);
    assert.equal(JSON.parse(String(sent[0].input.MessageBody)).attempts, 3);
    assert.equal(deletes.length, 1);
    assert.equal(changeVis.length, 0);
  });
  test('a retry holds the gate lock for the backoff plus one lease; completion releases it', async () => {
    // The task's message, delivered twice: the first delivery fails, the retry completes.
    const body = JSON.stringify({
      mediaId: 'm1',
      pipeline: 'photo',
      previews: [variant()],
      gateOwner: 'g1',
    });
    const { client, deletes } = makeFakeSqsClient({
      outputs: {
        ReceiveMessageCommand: [
          { Messages: [message({ Body: body })] },
          {
            Messages: [
              message({
                Body: body,
                ReceiptHandle: 'rh-2',
                Attributes: { ApproximateReceiveCount: '2' },
              }),
            ],
          },
        ],
      },
    });
    // The default lease (60 s) and a 1 s backoff.
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      client,
      timing: fastTiming,
    });
    const { leaseMs, retryBackoffMs } = timingOf(tasks, 'default');
    // The gate lock the Dispatcher took when it queued the task, under the owner the body carries.
    const locks = clockLocks();
    const key = gateKey('default', 'default', 'm1', 'photo');
    assert.equal(await locks.acquire(key, 'g1', 600_000), true);
    let deliveries = 0;
    const seen: { event: string; left?: number }[] = [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    try {
      await consume(tasks, {
        signal: ctrl.signal,
        queue: 'default',
        logger: recordingLogger().logger,
        handle: async () => {
          deliveries += 1;
          if (deliveries === 1) {
            throw new Error('handler boom');
          }
        },
        coordinationOf: () => ({
          cooldownMs: 600_000,
          gateTtlMs: 600_000,
          locks,
        }),
        onEvent: (event) => {
          const lock = locks.entry(key);
          seen.push({
            event,
            ...(lock ? { left: lock.expiresAt - Date.now() } : {}),
          });
          if (event === 'completed') {
            ctrl.abort();
          }
        },
      });
    } finally {
      clearTimeout(timer);
    }
    assert.deepEqual(
      seen.map(({ event }) => event),
      ['failed', 'completed'],
    );
    const held = leaseMs + retryBackoffMs.base;
    const left = seen[0].left ?? 0;
    assert.ok(
      // More than the lease alone, at most the lease plus the backoff.
      left > leaseMs && left <= held,
      `held for ${left} ms after the failure (expected about ${held})`,
    );
    assert.equal(seen[1].left, undefined, 'released on completion');
    assert.equal(locks.entry(key), undefined);
    assert.deepEqual(deletes, [{ QueueUrl: 'q', ReceiptHandle: 'rh-2' }]);
  });
});

describe('SqsTaskQueue options', () => {
  test('accepts any timing at construction; the core validates it when it reads the timing', () => {
    // Built outside assert.throws, so a constructor that checks the timing fails the test.
    const badLease = new SqsTaskQueue({
      queueUrl: 'q',
      timing: { leaseMs: 0 },
    });
    const removed = new SqsTaskQueue({
      queueUrl: 'q',
      timing: { lockTtlMs: { dispatch: 60_000, worker: 30_000 } } as never,
    });
    assert.throws(
      () => timingOf(badLease, 'default'),
      (err: Error & { code?: string }) =>
        err.code === 'RESIZE_CONFIG_QUEUE_LEASE_INVALID',
    );
    // A plain-Node host that still passes lock TTLs is told where they went.
    assert.throws(
      () => timingOf(removed, 'default'),
      (err: Error & { code?: string }) =>
        err.code === 'RESIZE_CONFIG_REMOVED_KEY' &&
        /coordination/.test(err.message),
    );
  });
  test('neither queueUrl nor a queues entry is RESIZE_SQS_QUEUE_URL_REQUIRED', () => {
    for (const opts of [
      undefined,
      {},
      { queueUrl: '' },
      { queues: {} },
      { queueUrl: '', queues: { bulk: '' } },
    ]) {
      assert.throws(
        () => new SqsTaskQueue(opts as never),
        (err: unknown) =>
          err instanceof ResizeSetupError &&
          err.code === 'RESIZE_SQS_QUEUE_URL_REQUIRED',
      );
    }
  });
  test('queueUrl may be left out when queues names the queues; queues.default serves default', async () => {
    const DEFAULT_URL = 'https://q/default';
    const { client, sent, receiveParams } = makeFakeSqsClient({
      messageId: 'mid',
    });
    const tasks = new SqsTaskQueue({
      queues: { default: DEFAULT_URL, bulk: BULK_URL },
      client,
    });
    assert.equal(tasks.servesQueue('default'), true);
    assert.equal(tasks.servesQueue('bulk'), true);
    assert.equal(tasks.servesQueue('other'), false);
    await tasks.add(newTask());
    await tasks.add(newTask({ queue: 'bulk' }));
    await tasks.claim('default', 60_000);
    assert.deepEqual(
      sent.map((command) => command.input.QueueUrl),
      [DEFAULT_URL, BULK_URL],
    );
    assert.equal(receiveParams[0].QueueUrl, DEFAULT_URL);
    // Without a URL for 'default', that name is not served.
    const bulkOnly = new SqsTaskQueue({ queues: { bulk: BULK_URL }, client });
    assert.equal(bulkOnly.servesQueue('default'), false);
    assert.equal(bulkOnly.servesQueue('bulk'), true);
    await assert.rejects(
      () => bulkOnly.add(newTask()),
      (err: unknown) =>
        err instanceof ResizeSetupError &&
        err.code === 'RESIZE_SQS_QUEUE_UNKNOWN',
    );
    // An empty queueUrl beside queues.default: that entry serves 'default'.
    assert.equal(
      new SqsTaskQueue({
        queueUrl: '',
        queues: { default: DEFAULT_URL },
        client,
      }).servesQueue('default'),
      true,
    );
    // queueUrl, when set, is the default queue's URL.
    const both = new SqsTaskQueue({
      queueUrl: 'https://q/url',
      queues: { default: DEFAULT_URL },
      client,
    });
    await both.add(newTask());
    assert.equal(sent.at(-1)?.input.QueueUrl, 'https://q/url');
  });
  test('getTiming(queue) asks the option for that name', () => {
    const asked: string[] = [];
    const timing = { leaseMs: 90_000 };
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      queues: { bulk: BULK_URL },
      timing,
      getTiming: (name) => {
        asked.push(name);
        return name === 'bulk' ? { leaseMs: 30_000 } : undefined;
      },
    });
    assert.deepEqual(tasks.getTiming('bulk'), { leaseMs: 30_000 });
    assert.equal(tasks.getTiming('default'), timing, 'falls back to timing');
    assert.deepEqual(asked, ['bulk', 'default']);
    assert.equal(timingOf(tasks, 'bulk').leaseMs, 30_000);
    assert.equal(timingOf(tasks, 'default').leaseMs, 90_000);
  });
  test('serves only the default queue and configured names and exposes its timing', () => {
    const timing = { idlePollMs: 123 };
    const tasks = new SqsTaskQueue({
      queueUrl: 'q',
      queues: { bulk: BULK_URL },
      timing,
    });
    assert.equal(tasks.servesQueue('default'), true);
    assert.equal(tasks.servesQueue('bulk'), true);
    assert.equal(tasks.servesQueue('unknown'), false);
    assert.equal(tasks.getTiming('default'), timing);
    assert.deepEqual(
      new SqsTaskQueue({ queueUrl: 'q' }).getTiming('default'),
      {},
    );
  });
});

describe('delivered messages', () => {
  const url = 'https://sqs.eu-west-1.amazonaws.com/123456789012/resize';
  const arn = 'arn:aws:sqs:eu-west-1:123456789012:resize';
  const fake = makeFakeSqsClient().client;

  test('carriesSource compares the ARN account and name with the last two path parts of the URL', () => {
    const q = new SqsTaskQueue({
      queueUrl: url,
      queues: { local: 'http://localhost:4566/000000000000/bulk' },
      client: fake,
    });
    assert.equal(q.carriesSource('default', arn), true);
    assert.equal(
      q.carriesSource('local', 'arn:aws:sqs:us-east-1:000000000000:bulk'),
      true,
    );
    assert.equal(
      q.carriesSource('default', 'arn:aws:sqs:eu-west-1:999999999999:resize'),
      false,
    );
    assert.equal(
      q.carriesSource('default', 'arn:aws:sqs:eu-west-1:123456789012:other'),
      false,
    );
    assert.equal(q.carriesSource('default', 'not-an-arn'), false);
    assert.equal(
      q.carriesSource('default', 'arn:aws:sns:eu-west-1:123456789012:resize'),
      false,
    );
    assert.equal(q.carriesSource('unknown', arn), false);
  });

  test('carriesSource takes any partition and ignores a trailing slash on the URL', () => {
    const q = new SqsTaskQueue({ queueUrl: `${url}/`, client: fake });
    assert.equal(q.carriesSource('default', arn), true);
    assert.equal(
      q.carriesSource(
        'default',
        'arn:aws-us-gov:sqs:us-gov-west-1:123456789012:resize',
      ),
      true,
    );
  });

  test('carriesSource refuses an ARN with a missing or an extra part', () => {
    const q = new SqsTaskQueue({ queueUrl: url, client: fake });
    for (const source of [
      '',
      'arn:aws:sqs:eu-west-1:123456789012',
      'arn:aws:sqs::123456789012:resize',
      'arn:aws:sqs:eu-west-1:123456789012:resize:extra',
      'xarn:aws:sqs:eu-west-1:123456789012:resize',
    ]) {
      assert.equal(q.carriesSource('default', source), false, source);
    }
  });

  test('carriesSource answers false for a configured URL it cannot read, and reads no host as a path part', () => {
    const q = new SqsTaskQueue({
      queueUrl: url,
      queues: {
        relative: 'not a url',
        empty: '',
        hostOnly: 'https://123456789012/resize',
      },
      client: fake,
    });
    assert.equal(q.carriesSource('relative', arn), false);
    assert.equal(q.carriesSource('empty', arn), false);
    assert.equal(q.carriesSource('hostOnly', arn), false);
  });

  test('taskOfDelivery reads a message as claim reads a received one', async () => {
    const q = new SqsTaskQueue({ queueUrl: url, client: fake });
    const body = JSON.stringify({
      resizer: 'listings',
      mediaId: 'm',
      pipeline: 'p',
      previews: [],
      gateOwner: 'g',
    });
    const task = await q.taskOfDelivery(
      { id: 'm-1', receipt: 'rh-1', receiveCount: '3', body },
      'default',
    );
    assert.deepEqual(task, {
      taskId: 'm-1',
      resizer: 'listings',
      queue: 'default',
      mediaId: 'm',
      pipeline: 'p',
      previews: [],
      token: JSON.stringify([url, 'rh-1']),
      attempts: 3,
      gateOwner: 'g',
    });
    const { client } = makeFakeSqsClient({
      message: {
        MessageId: 'm-1',
        ReceiptHandle: 'rh-1',
        Attributes: { ApproximateReceiveCount: '3' },
        Body: body,
      },
    });
    const claimed = await new SqsTaskQueue({ queueUrl: url, client }).claim(
      'default',
      60_000,
    );
    assert.deepEqual(task, claimed);
  });

  test('reading a task sends nothing: the message is already held', async () => {
    const { client, commands } = makeFakeSqsClient();
    const q = new SqsTaskQueue({ queueUrl: url, client });
    await q.taskOfDelivery(
      {
        id: 'm',
        receipt: 'r',
        body: JSON.stringify({ mediaId: 'm', pipeline: 'p' }),
      },
      'default',
    );
    assert.deepEqual(commands, []);
  });

  test('the token holds the URL of the consumed queue, not of the queue the body names', async () => {
    const q = new SqsTaskQueue({
      queues: { default: url, bulk: `${url}-bulk` },
      client: fake,
    });
    const task = await q.taskOfDelivery(
      {
        id: 'm',
        receipt: 'r',
        body: JSON.stringify({ queue: 'bulk', mediaId: 'm', pipeline: 'p' }),
      },
      'default',
    );
    assert.ok(task !== 'left' && task !== 'discarded');
    assert.equal(task.queue, 'bulk');
    assert.deepEqual(JSON.parse(task.token), [url, 'r']);
  });

  test('a body without resizer, queue or previews reads with the defaults of the consumed queue', async () => {
    const q = new SqsTaskQueue({
      queues: { bulk: `${url}-bulk` },
      client: fake,
    });
    const task = await q.taskOfDelivery(
      {
        id: 'm',
        receipt: 'r',
        body: JSON.stringify({ mediaId: 'm', pipeline: 'p' }),
      },
      'bulk',
    );
    assert.ok(task !== 'left' && task !== 'discarded');
    assert.equal(task.resizer, 'default');
    assert.equal(task.queue, 'bulk');
    assert.deepEqual(task.previews, []);
    assert.equal('gateOwner' in task, false);
  });

  test('a message without a receive count reads as attempt 1 and warns once', async () => {
    const warnings: unknown[][] = [];
    const q = new SqsTaskQueue({
      queueUrl: url,
      client: fake,
      logger: {
        info() {},
        warn: (...args: unknown[]) => warnings.push(args),
        error() {},
      },
    });
    const delivered = {
      id: 'm',
      receipt: 'r',
      body: JSON.stringify({ mediaId: 'm', pipeline: 'p' }),
    };
    for (let i = 0; i < 2; i += 1) {
      const task = await q.taskOfDelivery(delivered, 'default');
      assert.ok(task !== 'left' && task !== 'discarded');
      assert.equal(task.attempts, 1);
    }
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /ApproximateReceiveCount/);
  });

  test('an unknown queue rejects with RESIZE_SQS_QUEUE_UNKNOWN', async () => {
    const q = new SqsTaskQueue({ queueUrl: url, client: fake });
    await assert.rejects(
      q.taskOfDelivery({ id: 'm', receipt: 'r', body: '{}' }, 'unknown'),
      { code: 'RESIZE_SQS_QUEUE_UNKNOWN' },
    );
  });

  test('a malformed body with a dead-letter queue is moved and reported discarded', async () => {
    const { client, sent, deletes } = makeFakeSqsClient();
    const { logger } = recordingLogger();
    const q = new SqsTaskQueue({
      queueUrl: url,
      deadLetterQueueUrl: `${url}-dead`,
      client,
      logger,
    });
    assert.equal(
      await q.taskOfDelivery(
        { id: 'm', receipt: 'r', body: '{not json' },
        'default',
      ),
      'discarded',
    );
    assert.equal(sent[0].input.MessageBody, '{not json');
    assert.equal(sent[0].input.QueueUrl, `${url}-dead`);
    assert.deepEqual(deletes[0], { QueueUrl: url, ReceiptHandle: 'r' });
  });

  test('a malformed body without a dead-letter queue is logged and left', async () => {
    const { client, commands } = makeFakeSqsClient();
    const { errors, logger } = recordingLogger();
    const q = new SqsTaskQueue({ queueUrl: url, client, logger });
    for (const body of ['{not json', JSON.stringify({ mediaId: 'm' })]) {
      assert.equal(
        await q.taskOfDelivery({ id: 'm', receipt: 'r', body }, 'default'),
        'left',
      );
    }
    assert.deepEqual(commands, []);
    assert.equal(errors.length, 2);
    assert.match(String(errors[0][0]), /malformed task body in message m/);
  });

  test('a dead-letter send that fails rejects, so the message stays', async () => {
    const { client, deletes } = makeFakeSqsClient({
      outputs: { SendMessageCommand: [new Error('down')] },
    });
    const { logger } = recordingLogger();
    const q = new SqsTaskQueue({
      queueUrl: url,
      deadLetterQueueUrl: `${url}-dead`,
      client,
      logger,
    });
    await assert.rejects(
      q.taskOfDelivery({ id: 'm', receipt: 'r', body: '{not json' }, 'default'),
      /down/,
    );
    assert.deepEqual(deletes, []);
  });
});

describe('SqsTaskQueue.fromConfig', () => {
  test("one queue for one backend's entries, each name with its URL and timing", async (t) => {
    const { errors, logger } = recordingLogger();
    // The factory has grouped these entries into one backend (same connection settings) and
    // checked their URLs; the driver takes the first entry's connection settings.
    const entries = resolveQueueEntries(
      {
        a: {
          driver: 'sqs',
          queueUrl: 'https://sqs.example/a',
          deadLetterQueueUrl: 'https://sqs.example/dead',
          waitTimeSeconds: 3,
          region: 'eu-west-1',
          maxAttempts: 7,
        },
        b: {
          driver: 'sqs',
          queueUrl: 'https://sqs.example/b',
          deadLetterQueueUrl: 'https://sqs.example/dead',
          waitTimeSeconds: 3,
          region: 'eu-west-1',
          leaseMs: 45_000,
        },
      },
      'src/config/resize.ts',
    ) as QueueEntry<SqsQueueConfig>[];
    const tasks = SqsTaskQueue.fromConfig(entries, {
      logger,
      where: 'src/config/resize.ts',
      database: undefined,
    });
    assert.ok(tasks instanceof SqsTaskQueue);
    assert.equal(tasks.servesQueue('a'), true);
    assert.equal(tasks.servesQueue('b'), true);
    assert.equal(tasks.servesQueue('c'), false);
    assert.equal(tasks.servesQueue('default'), false);
    assert.equal(timingOf(tasks, 'a').maxAttempts, 7);
    assert.equal(
      timingOf(tasks, 'b').maxAttempts,
      defaultQueueOptions.maxAttempts,
    );
    assert.equal(timingOf(tasks, 'b').leaseMs, 45_000);
    assert.deepEqual(tasks.getTiming('c'), {});
    // The client the driver builds itself (no `client` key in a config): its sends are recorded.
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    let region: unknown;
    t.mock.method(
      SQSClient.prototype,
      'send',
      async function (this: SQSClient, command: FakeCommand) {
        region = await this.config.region();
        sent.push({ name: command.constructor.name, input: command.input });
        return command.constructor.name === 'ReceiveMessageCommand'
          ? { Messages: [message({ Body: 'not json' })] }
          : { MessageId: 'm' };
      },
    );
    await tasks.add(newTask({ queue: 'b' }));
    assert.equal(await tasks.claim('a', 30_000), null);
    assert.equal(region, 'eu-west-1');
    assert.deepEqual(
      sent.map(({ name, input }) => [name, input.QueueUrl]),
      [
        ['SendMessageCommand', 'https://sqs.example/b'],
        ['ReceiveMessageCommand', 'https://sqs.example/a'],
        ['SendMessageCommand', 'https://sqs.example/dead'],
        ['DeleteMessageCommand', 'https://sqs.example/a'],
      ],
    );
    assert.equal(sent[1].input.WaitTimeSeconds, 3);
    assert.equal(errors.length, 1, 'the context logger gets the driver logs');
  });
});
