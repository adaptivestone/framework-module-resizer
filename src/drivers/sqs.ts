// SqsTaskQueue: the task queue on Amazon SQS. Each TaskQueue operation is one SQS call — the core
// owns the worker loop, retries and dead-lettering, so SQS behaves exactly like the database queue:
//   claim    = ReceiveMessage (visibility timeout = lease; ApproximateReceiveCount = attempts)
//   renew    = ChangeMessageVisibility        complete = DeleteMessage
//   retry    = ChangeMessageVisibility(delay) dead     = send to deadLetterQueueUrl (if set), delete
//   release  = ChangeMessageVisibility(0)
// `gateOwner` is the core's gate-lock token; SQS only carries it.
// A message pushed to the process (taskOfDelivery) reads as a received one; reading sends nothing.
// The SQS client is built from region/endpoint on first use unless the host passes `client`;
// credentials come from the AWS provider chain. Subpath-only entry: the optional AWS SDK peer is
// resolved only when this file is imported, so a missing SDK fails at the host's import line.
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import type {
  DeliveredMessage,
  DeliveredTask,
  DeliveryQueue,
} from '../contracts/delivery.ts';
import type { QueueDriverContext, QueueEntry } from '../contracts/drivers.ts';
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
import type {
  MissingPreview,
  QueueTimingOptions,
  ResizeLogger,
  SqsQueueConfig,
} from '../types.d.ts';

export interface SqsTaskQueueOptions {
  // The 'default' queue's URL; it may be left out when `queues` names it, or when this task queue
  // serves only other names. At least one of the two must give a URL.
  queueUrl?: string;
  queues?: Record<string, string>; // queue names → queue URLs ('default' too, unless queueUrl)
  // Where dead tasks go (their body plus the error), before they are deleted. Without it a dead
  // task is logged and deleted. One for every queue name.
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

const MAX_VISIBILITY_SECONDS = 43_200; // SQS limit: 12 hours

// arn:<partition>:sqs:<region>:<account>:<name>
const SQS_ARN = /^arn:[^:]+:sqs:[^:]+:([^:]+):([^:]+)$/;
// The last two path parts of a queue URL, after its scheme and host. A regular expression and not
// `new URL`, so a malformed configured URL answers no match instead of throwing.
const QUEUE_URL_TAIL =
  /^[a-z][a-z\d+.-]*:\/\/[^/]+\/(?:[^?#]*\/)?([^/?#]+)\/([^/?#]+)\/?$/i;

const seconds = (ms: number): number =>
  Math.min(MAX_VISIBILITY_SECONDS, Math.max(0, Math.ceil(ms / 1000)));

// A receipt handle that no longer works means another receive took the message: the lease is lost.
const isLostReceipt = (err: unknown): boolean => {
  const name = (err as { name?: unknown })?.name;
  return (
    name === 'ReceiptHandleIsInvalid' ||
    name === 'MessageNotInflight' ||
    name === 'InvalidParameterValue'
  );
};

export class SqsTaskQueue extends TaskQueue implements DeliveryQueue {
  readonly #opts: SqsTaskQueueOptions;
  #client: SQSClient | undefined;
  #warnedNoReceiveCount = false;

  constructor(opts: SqsTaskQueueOptions) {
    super();
    if (!opts?.queueUrl && !Object.values(opts?.queues ?? {}).some(Boolean)) {
      throw new ResizeSetupError(
        'resize sqs: `queueUrl` or a `queues` entry is required',
        { code: 'RESIZE_SQS_QUEUE_URL_REQUIRED' },
      );
    }
    // erasableSyntaxOnly: no parameter properties — assign fields explicitly.
    this.#opts = opts;
  }

  /**
   * The task queue of one SQS backend: `entries` are the `queues` entries that share its
   * connection settings (region, endpoint, dead-letter queue and long poll), already checked to
   * have one queueUrl each. Each name is served from its own queueUrl with its own timing; the
   * connection settings are read from the first entry, as every entry carries the same ones.
   * It builds no client and sends nothing: the client is made on first use, and connection checks
   * belong to verify().
   */
  static fromConfig(
    entries: readonly QueueEntry<SqsQueueConfig>[],
    ctx: QueueDriverContext,
  ): SqsTaskQueue {
    const timing = new Map(entries.map((entry) => [entry.name, entry.timing]));
    const first: Partial<SqsQueueConfig> = entries[0]?.section ?? {};
    const { deadLetterQueueUrl, waitTimeSeconds, region, endpoint } = first;
    return new SqsTaskQueue({
      queues: Object.fromEntries(
        entries.map((entry) => [entry.name, entry.section.queueUrl]),
      ),
      ...(deadLetterQueueUrl ? { deadLetterQueueUrl } : {}),
      ...(waitTimeSeconds === undefined ? {} : { waitTimeSeconds }),
      ...(region ? { region } : {}),
      ...(endpoint ? { endpoint } : {}),
      getTiming: (queue) => timing.get(queue),
      logger: ctx.logger,
    });
  }

  get #logger(): ResizeLogger {
    return this.#opts.logger ?? console;
  }

  #sqs(): SQSClient {
    if (this.#opts.client) {
      return this.#opts.client;
    }
    this.#client ??= new SQSClient({
      ...(this.#opts.region !== undefined ? { region: this.#opts.region } : {}),
      ...(this.#opts.endpoint !== undefined
        ? { endpoint: this.#opts.endpoint }
        : {}),
    });
    return this.#client;
  }

  // The URL of a queue name: 'default' is queueUrl, else its `queues` entry; any other name is
  // its `queues` entry only.
  #urlOf(queue: string): string | undefined {
    const queues = this.#opts.queues ?? {};
    const named = Object.hasOwn(queues, queue) ? queues[queue] : undefined;
    return queue === 'default' ? this.#opts.queueUrl || named : named;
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
    return this.#opts.getTiming?.(queue) ?? this.#opts.timing ?? {};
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
    const out = await this.#sqs().send(
      new SendMessageCommand({
        QueueUrl: this.#queueUrl(task.queue),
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
    const out = await this.#sqs().send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: this.#opts.waitTimeSeconds ?? 10,
        VisibilityTimeout: Math.max(1, seconds(leaseMs)),
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }),
      signal ? { abortSignal: signal } : {},
    );
    const message = out.Messages?.[0];
    if (!message?.ReceiptHandle) {
      return null;
    }
    const task = await this.#read(queue, queueUrl, message, signal);
    return typeof task === 'string' ? null : task;
  }

  /**
   * Whether `source`, the ARN a transport names a message's queue by, is `queue`: its account and
   * name equal the last two path parts of the queue's URL. The region is not compared, since a
   * local endpoint's URL does not hold it. Internal: it may change in any release.
   */
  carriesSource(queue: string, source: string): boolean {
    const arn = SQS_ARN.exec(source);
    const url = QUEUE_URL_TAIL.exec(this.#urlOf(queue) ?? '');
    return Boolean(arn && url && arn[1] === url[1] && arn[2] === url[2]);
  }

  /**
   * The task of a message pushed to the process from `queue`, read as `claim` reads a received
   * one. Internal: it may change in any release.
   */
  async taskOfDelivery(
    message: DeliveredMessage,
    queue: string,
    opts?: QueueOperationOptions,
  ): Promise<DeliveredTask> {
    return this.#read(
      queue,
      this.#queueUrl(queue),
      {
        MessageId: message.id,
        ReceiptHandle: message.receipt,
        Body: message.body,
        ...(message.receiveCount === undefined
          ? {}
          : { Attributes: { ApproximateReceiveCount: message.receiveCount } }),
      },
      opts?.signal,
    );
  }

  async renew(
    task: ClaimedTask,
    leaseMs: number,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    return this.#setVisibility(task, Math.max(1, seconds(leaseMs)), opts);
  }

  // SQS fences less than Mongo: it accepts a delete with an outdated receipt handle and keeps the
  // message. After a lost lease this may report true and the task runs again; the worker skips
  // previews that already exist.
  async complete(
    task: ClaimedTask,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    const [queueUrl, receiptHandle] = parseToken(task.token);
    try {
      await this.#sqs().send(
        new DeleteMessageCommand({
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
        seconds(next.retryAt.getTime() - Date.now()),
        opts,
      );
    }
    const [queueUrl, receiptHandle] = parseToken(task.token);
    // Copy first, then delete: a failed send leaves the message for a retry, so a dead task is
    // never lost. If the delete then finds the lease lost, another worker holds the task and the
    // dead-letter queue may get a second copy later — a rare duplicate, never a loss.
    if (this.#opts.deadLetterQueueUrl) {
      await this.#sqs().send(
        new SendMessageCommand({
          QueueUrl: this.#opts.deadLetterQueueUrl,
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
      this.#logger.error(
        `resize sqs: task ${task.taskId} is dead and no deadLetterQueueUrl is set — deleting it (${error})`,
      );
    }
    try {
      await this.#sqs().send(
        new DeleteMessageCommand({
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
    try {
      await this.#sqs().send(
        new ChangeMessageVisibilityCommand({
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

  // The task of a held message, which has a ReceiptHandle: both callers see to that. `queueUrl` is
  // the queue it came from.
  async #read(
    queue: string,
    queueUrl: string,
    message: Message,
    signal?: AbortSignal,
  ): Promise<DeliveredTask> {
    const body = parseBody(message);
    if (!body) {
      const moved = await this.#discard(
        queueUrl,
        message,
        'malformed task body',
        signal,
      );
      return moved ? 'discarded' : 'left';
    }
    const receiveCount = message.Attributes?.ApproximateReceiveCount;
    if (receiveCount === undefined && !this.#warnedNoReceiveCount) {
      // Clients before @aws-sdk/client-sqs 3.572 drop MessageSystemAttributeNames: every delivery
      // then reads as attempt 1, so a failing task would be retried forever. A pushed record gets
      // here with its count, since the handler lists one without it.
      this.#warnedNoReceiveCount = true;
      this.#logger.warn(
        'resize sqs: a message came without ApproximateReceiveCount — attempts cannot be counted, so failing tasks are never dead-lettered; a worker needs @aws-sdk/client-sqs >= 3.572',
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
      // The URL travels with the token: complete/fail/renew act on the queue it came from.
      token: JSON.stringify([queueUrl, receipt]),
      attempts: Number(receiveCount ?? 1),
      ...(typeof body.gateOwner === 'string'
        ? { gateOwner: body.gateOwner }
        : {}),
      ...(typeof body.gateKey === 'string' ? { gateKey: body.gateKey } : {}),
    };
  }

  // A message the module can't read never becomes a task: move it to the dead-letter queue when
  // there is one, otherwise leave it to the queue's own redrive policy. Resolves whether it moved.
  async #discard(
    queueUrl: string,
    message: Message,
    reason: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    this.#logger.error(`resize sqs: ${reason} in message ${message.MessageId}`);
    if (!this.#opts.deadLetterQueueUrl || !message.ReceiptHandle) {
      return false;
    }
    await this.#sqs().send(
      new SendMessageCommand({
        QueueUrl: this.#opts.deadLetterQueueUrl,
        MessageBody: message.Body ?? '',
      }),
      signal ? { abortSignal: signal } : {},
    );
    await this.#sqs().send(
      new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: message.ReceiptHandle,
      }),
      signal ? { abortSignal: signal } : {},
    );
    return true;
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

function parseToken(token: string): [string, string] {
  const [queueUrl, receiptHandle] = JSON.parse(token) as [string, string];
  return [queueUrl, receiptHandle];
}
