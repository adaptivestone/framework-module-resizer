// SqsTaskQueue: the task queue on Amazon SQS. Each TaskQueue operation is one SQS call — the core
// owns the worker loop, retries and dead-lettering, so SQS behaves exactly like the database queue:
//   claim    = ReceiveMessage (visibility timeout = lease; ApproximateReceiveCount = attempts)
//   renew    = ChangeMessageVisibility        complete = DeleteMessage
//   retry    = ChangeMessageVisibility(delay) dead     = send to deadLetterQueueUrl (if set), delete
//   release  = ChangeMessageVisibility(0)
// `gateOwner` is the core's gate-lock token; SQS only carries it.
// `@aws-sdk/client-sqs` is an optional peer: it is imported, and the client built from
// region/endpoint unless the host passes `client`, once a task queue is constructed, so this file
// loads without it. Credentials come from the AWS provider chain.
import type { Message, SQSClient } from '@aws-sdk/client-sqs';
import type { DriverContext, QueueEntry } from '../contracts/drivers.ts';
import {
  type ClaimedTask,
  type ClaimOptions,
  type FailOptions,
  type NewTask,
  type QueueOperationOptions,
  type TaskAddResult,
  TaskQueue,
} from '../contracts/taskQueue.ts';
import { ResizeSetupError } from '../errors.ts';
import { logNeverThrow } from '../helpers/log.ts';
import { importDriver, once } from '../helpers/peers.ts';
import {
  sqsVisibilitySeconds,
  validateSqsTiming,
} from '../helpers/sqsTiming.ts';
import type {
  MissingPreview,
  QueueTimingOptions,
  ResizeLogger,
  SqsQueueConfig,
} from '../types.d.ts';

/** One queue name's own settings; a missing one takes the task queue's. */
interface SqsQueueOptions {
  queueUrl: string;
  deadLetterQueueUrl?: string;
  waitTimeSeconds?: number;
}

export interface SqsTaskQueueOptions {
  // The 'default' queue's URL; it may be left out when `queues` names it, or when this task queue
  // serves only other names. At least one of the two must give a URL.
  queueUrl?: string;
  // Queue names → queue URLs, or a queue's own settings ('default' too, unless queueUrl).
  queues?: Record<string, string | SqsQueueOptions>;
  // Where dead tasks go (their body plus the error), before they are deleted. Without it a dead
  // task is logged and deleted.
  deadLetterQueueUrl?: string;
  // Timing of every queue name; missing values use defaultQueueOptions. The core checks the timing
  // on first use, not here.
  timing?: Partial<QueueTimingOptions>;
  // One queue name's timing, read on that name's first use; when it gives none, `timing` applies.
  getTiming?: (queue: string) => Partial<QueueTimingOptions> | undefined;
  waitTimeSeconds?: number; // long poll per claim, 0–20; default 10
  logger?: ResizeLogger; // default: console
  region?: string;
  endpoint?: string;
  client?: SQSClient; // an existing client (custom credentials, proxy, shared instance)
}

interface Aws {
  sdk: typeof import('@aws-sdk/client-sqs');
  client: SQSClient;
}

// The message body: the durable, ctx-free task payload.
interface TaskBody {
  resizer?: string;
  queue?: string;
  mediaId: string;
  pipeline: string;
  previews: MissingPreview[];
  gateOwner?: string;
  gateKey?: string;
}

// A receipt handle that no longer works means another receive took the message: the lease is lost.
const isLostReceipt = (err: unknown): boolean => {
  const name = (err as { name?: unknown })?.name;
  return (
    name === 'ReceiptHandleIsInvalid' ||
    name === 'MessageNotInflight' ||
    name === 'InvalidParameterValue'
  );
};

export class SqsTaskQueue extends TaskQueue {
  readonly #opts: SqsTaskQueueOptions;
  // What selected this task queue, for the message of a missing SDK.
  #where = 'new SqsTaskQueue()';
  // The SDK and the client, loaded once. A missing package is
  // RESIZE_PEER_MISSING, and the next call tries again.
  readonly #load = once(async (): Promise<Aws> => {
    const sdk = await importDriver(
      () => import('@aws-sdk/client-sqs'),
      'sqs',
      ['@aws-sdk/client-sqs'],
      this.#where,
    );
    const { client, region, endpoint } = this.#opts;
    return {
      sdk,
      client:
        client ??
        new sdk.SQSClient({
          ...(region !== undefined ? { region } : {}),
          ...(endpoint !== undefined ? { endpoint } : {}),
        }),
    };
  });
  #warnedNoReceiveCount = false;

  constructor(opts: SqsTaskQueueOptions) {
    super();
    // erasableSyntaxOnly: no parameter properties — assign fields explicitly.
    this.#opts = opts;
    const names = Object.keys(opts?.queues ?? {});
    if (!opts?.queueUrl && !names.some((name) => this.#urlOf(name))) {
      throw new ResizeSetupError(
        'resize sqs: `queueUrl` or a `queues` entry is required',
        { code: 'RESIZE_SQS_QUEUE_URL_REQUIRED' },
      );
    }
    // Load the SDK now, so that the import does not spend the time limit of the first request; in a
    // microtask, since fromConfig() sets `#where` first. A failure is met again, and reported, by
    // the first call.
    queueMicrotask(() => {
      this.#load().catch(() => {});
    });
  }

  /**
   * The task queue of the SQS `queues` entries, already checked (see resolveQueueEntries). Each
   * name is served from its own queueUrl with its own timing, dead-letter queue and long poll;
   * region and endpoint are read from the first entry, as every entry has the same ones. It sends
   * nothing.
   */
  static fromConfig(
    entries: readonly QueueEntry<SqsQueueConfig>[],
    ctx: DriverContext,
  ): SqsTaskQueue {
    const timing = new Map(entries.map((entry) => [entry.name, entry.timing]));
    const { region, endpoint } = entries[0]?.section ?? {};
    const tasks = new SqsTaskQueue({
      queues: Object.fromEntries(
        entries.map(({ name, section }) => [
          name,
          {
            queueUrl: section.queueUrl,
            deadLetterQueueUrl: section.deadLetterQueueUrl,
            waitTimeSeconds: section.waitTimeSeconds,
          },
        ]),
      ),
      ...(region ? { region } : {}),
      ...(endpoint ? { endpoint } : {}),
      getTiming: (queue) => timing.get(queue),
      logger: ctx.logger,
    });
    tasks.#where = `\`queues.${entries[0]?.name}\` in ${ctx.where}`;
    return tasks;
  }

  get #logger(): ResizeLogger {
    return this.#opts.logger ?? console;
  }

  /** The startup check: the SDK is installed. It does not contact SQS. */
  async verify(): Promise<void> {
    await this.#load();
  }

  // A queue name's own settings: its `queues` entry.
  #own(queue: string): Partial<SqsQueueOptions> {
    const queues = this.#opts.queues ?? {};
    const named = Object.hasOwn(queues, queue) ? queues[queue] : undefined;
    return typeof named === 'string' ? { queueUrl: named } : (named ?? {});
  }

  // The URL of a queue name: 'default' is queueUrl, else its `queues` entry; any other name is
  // its `queues` entry only.
  #urlOf(queue: string): string | undefined {
    const named = this.#own(queue).queueUrl;
    return queue === 'default' ? this.#opts.queueUrl || named : named;
  }

  #deadLetterUrl(queue: string): string | undefined {
    return this.#own(queue).deadLetterQueueUrl ?? this.#opts.deadLetterQueueUrl;
  }

  // The URL for a named queue. An unknown name is a wiring error, reported before any send or
  // receive, so a typo never silently drops or ignores tasks.
  #queueUrl(queue: string): string {
    const url = this.#urlOf(queue);
    if (!url) {
      throw new ResizeSetupError(
        `resize sqs: no queue URL for queue '${queue}' — add it to the SqsTaskQueue \`queues\` option`,
        { code: 'RESIZE_SQS_QUEUE_UNKNOWN' },
      );
    }
    return url;
  }

  /** Only the names with a URL (`queueUrl` for 'default', or a `queues` entry) are served. */
  servesQueue(queue: string): boolean {
    return Boolean(this.#urlOf(queue));
  }

  /** The `getTiming` option's timing for `queue`, else `timing`. */
  getTiming(queue: string): Partial<QueueTimingOptions> {
    const timing = this.#opts.getTiming?.(queue) ?? this.#opts.timing ?? {};
    validateSqsTiming(timing, queue);
    return timing;
  }

  /** SQS keeps no message invisible for more than 12 hours. */
  checkTiming(queue: string, timing: QueueTimingOptions): void {
    validateSqsTiming(timing, queue);
  }

  async add(
    task: NewTask,
    opts?: QueueOperationOptions,
  ): Promise<TaskAddResult> {
    const body: TaskBody = {
      resizer: task.resizer,
      queue: task.queue,
      mediaId: task.mediaId,
      pipeline: task.pipeline,
      previews: task.previews,
      ...(task.gateOwner !== undefined ? { gateOwner: task.gateOwner } : {}),
      ...(task.gateKey !== undefined ? { gateKey: task.gateKey } : {}),
    };
    const QueueUrl = this.#queueUrl(task.queue);
    const { sdk, client } = await this.#load();
    const out = await client.send(
      new sdk.SendMessageCommand({
        QueueUrl,
        MessageBody: JSON.stringify(body),
      }),
      opts?.signal ? { abortSignal: opts.signal } : {},
    );
    return typeof out.MessageId === 'string'
      ? { status: 'added', taskId: out.MessageId }
      : { status: 'unconfirmed' };
  }

  // `opts` is ignored: SQS cannot select messages by their content, so a claim may hand out a task
  // of any Resizer.
  async claim(
    queue: string,
    leaseMs: number,
    signal?: AbortSignal,
    _opts?: ClaimOptions,
  ): Promise<ClaimedTask | null> {
    const queueUrl = this.#queueUrl(queue);
    const { sdk, client } = await this.#load();
    const out = await client.send(
      new sdk.ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds:
          this.#own(queue).waitTimeSeconds ?? this.#opts.waitTimeSeconds ?? 10,
        VisibilityTimeout: Math.max(
          1,
          sqsVisibilitySeconds(leaseMs, 'leaseMs'),
        ),
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }),
      signal ? { abortSignal: signal } : {},
    );
    const message = out.Messages?.[0];
    if (!message?.ReceiptHandle) {
      return null;
    }
    return this.#read(queue, queueUrl, message, signal);
  }

  async renew(
    task: ClaimedTask,
    leaseMs: number,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    return this.#setVisibility(
      task,
      Math.max(1, sqsVisibilitySeconds(leaseMs, 'leaseMs')),
      opts,
    );
  }

  // SQS fences less than Mongo: it accepts a delete with an outdated receipt handle and keeps the
  // message. After a lost lease this may report true and the task runs again; the worker skips
  // previews that already exist.
  async complete(
    task: ClaimedTask,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    const [queueUrl, receiptHandle] = parseToken(task.token);
    const { sdk, client } = await this.#load();
    try {
      await client.send(
        new sdk.DeleteMessageCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: receiptHandle,
        }),
        opts?.signal ? { abortSignal: opts.signal } : {},
      );
      return true;
    } catch (err) {
      if (isLostReceipt(err)) {
        return false;
      }
      throw err;
    }
  }

  async fail(
    task: ClaimedTask,
    next: { retryAt: Date } | 'dead',
    error: string,
    opts?: FailOptions,
  ): Promise<boolean> {
    if (next !== 'dead') {
      return this.#setVisibility(
        task,
        sqsVisibilitySeconds(
          next.retryAt.getTime() - Date.now(),
          'retry delay',
        ),
        opts,
      );
    }
    const [queueUrl, receiptHandle, queue] = parseToken(task.token);
    const { sdk, client } = await this.#load();
    // Copy first, then delete: a failed send leaves the message for a retry, so a dead task is
    // never lost. If the delete then finds the lease lost, another worker holds the task and the
    // dead-letter queue may get a second copy later — a rare duplicate, never a loss.
    const deadLetterUrl = this.#deadLetterUrl(queue);
    if (deadLetterUrl) {
      await client.send(
        new sdk.SendMessageCommand({
          QueueUrl: deadLetterUrl,
          MessageBody: JSON.stringify({
            resizer: task.resizer,
            queue: task.queue,
            mediaId: task.mediaId,
            pipeline: task.pipeline,
            previews: task.previews,
            attempts: task.attempts,
            error,
          }),
        }),
        opts?.signal ? { abortSignal: opts.signal } : {},
      );
    } else {
      logNeverThrow(
        this.#logger,
        `resize sqs: task ${task.taskId} is dead and no deadLetterQueueUrl is set — deleting it (${error})`,
      );
    }
    try {
      await client.send(
        new sdk.DeleteMessageCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: receiptHandle,
        }),
        opts?.signal ? { abortSignal: opts.signal } : {},
      );
      return true;
    } catch (err) {
      if (isLostReceipt(err)) {
        return false;
      }
      throw err;
    }
  }

  // Visible again at once. SQS cannot lower a message's receive count, so unlike the database
  // queue this delivery still counts as an attempt: a task released on its last allowed delivery
  // is dead-lettered by the next claim without running.
  async release(
    task: ClaimedTask,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    return this.#setVisibility(task, 0, opts);
  }

  async #setVisibility(
    task: ClaimedTask,
    visibilitySeconds: number,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    const [queueUrl, receiptHandle] = parseToken(task.token);
    const { sdk, client } = await this.#load();
    try {
      await client.send(
        new sdk.ChangeMessageVisibilityCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: receiptHandle,
          VisibilityTimeout: visibilitySeconds,
        }),
        opts?.signal ? { abortSignal: opts.signal } : {},
      );
      return true;
    } catch (err) {
      if (isLostReceipt(err)) {
        return false;
      }
      throw err;
    }
  }

  // The task of a received message with a ReceiptHandle. `queueUrl` is the queue it came from.
  async #read(
    queue: string,
    queueUrl: string,
    message: Message,
    signal?: AbortSignal,
  ): Promise<ClaimedTask | null> {
    const body = parseBody(message);
    if (!body) {
      await this.#discard(queue, queueUrl, message, signal);
      return null;
    }
    const receiveCount = message.Attributes?.ApproximateReceiveCount;
    if (receiveCount === undefined && !this.#warnedNoReceiveCount) {
      // Clients before @aws-sdk/client-sqs 3.572 drop MessageSystemAttributeNames: every delivery
      // then reads as attempt 1, so a failing task would be retried forever.
      this.#warnedNoReceiveCount = true;
      logNeverThrow(
        this.#logger,
        'resize sqs: a message came without ApproximateReceiveCount — attempts cannot be counted, so failing tasks are never dead-lettered; a worker needs @aws-sdk/client-sqs >= 3.572',
        undefined,
        'warn',
      );
    }
    const receipt = message.ReceiptHandle as string;
    return {
      taskId: message.MessageId ?? receipt,
      resizer: body.resizer ?? 'default',
      queue: body.queue ?? queue,
      mediaId: body.mediaId,
      pipeline: body.pipeline,
      previews: body.previews ?? [],
      // The queue it came from travels with the token: complete, fail and renew act on its URL, and
      // a dead task goes to its dead-letter queue, whatever name the body holds.
      token: JSON.stringify([queueUrl, receipt, queue]),
      attempts: Number(receiveCount ?? 1),
      ...(typeof body.gateOwner === 'string'
        ? { gateOwner: body.gateOwner }
        : {}),
      ...(typeof body.gateKey === 'string' ? { gateKey: body.gateKey } : {}),
    };
  }

  // A message the module can't read never becomes a task: move it to the dead-letter queue when
  // there is one, otherwise leave it to the queue's own redrive policy.
  async #discard(
    queue: string,
    queueUrl: string,
    message: Message,
    signal?: AbortSignal,
  ): Promise<void> {
    logNeverThrow(
      this.#logger,
      `resize sqs: malformed task body in message ${message.MessageId}`,
    );
    const deadLetterUrl = this.#deadLetterUrl(queue);
    if (!deadLetterUrl || !message.ReceiptHandle) {
      return;
    }
    const { sdk, client } = await this.#load();
    await client.send(
      new sdk.SendMessageCommand({
        QueueUrl: deadLetterUrl,
        MessageBody: message.Body ?? '',
      }),
      signal ? { abortSignal: signal } : {},
    );
    await client.send(
      new sdk.DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: message.ReceiptHandle,
      }),
      signal ? { abortSignal: signal } : {},
    );
  }
}

function parseBody(message: Message): TaskBody | null {
  try {
    const body = JSON.parse(message.Body ?? '') as Partial<TaskBody>;
    if (
      typeof body?.mediaId !== 'string' ||
      typeof body.pipeline !== 'string'
    ) {
      return null;
    }
    return body as TaskBody;
  } catch {
    return null;
  }
}

/** The token of a claimed task: its queue's URL, its receipt handle and its queue's name. */
const parseToken = (token: string): [string, string, string] =>
  JSON.parse(token);
