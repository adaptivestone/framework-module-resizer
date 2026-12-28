// Task queue contract: where queued tasks wait. A database can hold them (MongoTaskQueue) or a
// message broker can (SqsTaskQueue). Every method is ONE atomic operation; the core owns everything
// else — the worker loop, lease heartbeat, task timeout, retry with backoff, dead-lettering, giving
// tasks back at shutdown and task events — so every backend behaves the same. A queue that gates
// by task keeps at most one active task per Resizer, media, pipeline and queue (see
// `gatesByTask`); for any other queue the core keeps that gate as a lock. Extend this class, or
// pass any object of the same shape (the core never checks `instanceof`).
import type {
  EnqueueReceipt,
  MissingPreview,
  QueueTimingOptions,
} from '../types.d.ts';

export interface QueueOperationOptions {
  signal?: AbortSignal;
}

/**
 * A task to store: variants of one media and pipeline, for one Resizer, on one queue. `gateOwner`
 * and `gateKey` are set for a queue without `gatesByTask`; preserve both in `claim()`.
 */
export interface NewTask {
  resizer: string;
  queue: string;
  mediaId: string;
  pipeline: string;
  previews: MissingPreview[];
  gateOwner?: string;
  gateKey?: string;
}

/**
 * A stored task, as observers and handlers see it: `attempts` counts its deliveries, this one
 * included. Tasks stored without resizer/queue read as 'default'.
 */
export interface LeasedTask {
  taskId: string;
  resizer: string;
  queue: string;
  mediaId: string;
  pipeline: string;
  previews: MissingPreview[];
  attempts: number;
}

/**
 * A task held by this worker: `token` fences every later write. `gateOwner` is what `add()`
 * received with the task, handed back unchanged.
 */
export interface ClaimedTask extends LeasedTask {
  token: string;
  gateOwner?: string;
  gateKey?: string;
  /** The durable demand revision captured by this claim. */
  demandVersion?: number;
}

/**
 * What `add()` did with a task:
 * - `added`: the complete requested payload is retained under `taskId`, either newly inserted or
 *   unioned into an active task;
 * - `in-flight`: only from a queue with `gatesByTask`: an active task of this Resizer, media,
 *   pipeline and queue exists, so nothing was stored. Give its `taskId` whenever the queue knows
 *   it (an `in-flight` without an id is logged once). Optional `previews`, with a non-empty
 *   `taskId`, is the COMPLETE canonical payload read from that pending or processing active
 *   task, with the same consistency as `findActive`. Dispatch matches that snapshot instead of
 *   reading the task again. Omit it for a dead task holding the gate during cooldown;
 * - `unconfirmed`: the queue cannot say whether the task was stored (a write error, a response
 *   lost after the write). The core counts nothing as queued: the read path logs it (once, until
 *   an add is confirmed again) and queues nothing more, and queued ensure reports the variants with
 *   RESIZE_ENQUEUE_UNCONFIRMED. On a queue with `gatesByTask` the gate is the queue's
 *   own: if the task was stored, its row is the active one and the next `add()` reports it
 *   `in-flight`. Beside a queue without `gatesByTask` the core keeps its gate lock for one lease
 *   (at most gateTtlMs), not released: a stored task is claimed and extends it within that time;
 *   otherwise it lapses and a later read queues the task. `retryable: false` means calling again
 *   cannot help until someone fixes what `causeCode` names; dispatch retains both in its issue.
 */
export type TaskAddResult =
  | { status: 'added'; taskId: string }
  | { status: 'in-flight'; taskId?: string; previews?: MissingPreview[] }
  | { status: 'unconfirmed'; retryable?: false; causeCode?: string };

/** Options for `claim()`. */
export interface ClaimOptions {
  /**
   * The Resizers this worker serves. A queue with `claimFilters` must claim only their tasks; one
   * that ignores the option may hand out any Resizer's task, which the worker then gives back
   * (`release`) or fails with RESIZE_NO_RESIZER, and must not declare `claimFilters`.
   */
  resizers?: readonly string[];
}

/** Options for `fail()`. */
export interface FailOptions {
  signal?: AbortSignal;
  /**
   * With `'dead'`: notify after a successful fenced write kept additional durable demand
   * claimable instead of dead-lettering it, before resolving `true`. The callback must not
   * throw. The core then reports this delivery as `failed`, without a dead-letter cooldown.
   */
  onContinued?: () => void;
  /**
   * With `'dead'`: how long a queue with `gatesByTask` must keep the dead task as the gate, from
   * now (the core always passes the cooldown of the task's Resizer; absent counts as 0, the gate
   * opens at once). A queue without `gatesByTask` ignores it: the core holds its gate lock for the
   * cooldown. A gating queue that ignores it opens the gate at once, so the next read queues the
   * failing media again.
   */
  cooldownMs?: number;
}

export type TaskEvent = 'completed' | 'failed' | 'deadLettered';

export type TaskEventHandler = (
  event: TaskEvent,
  task: LeasedTask,
  error?: unknown,
) => void | Promise<void>;

export abstract class TaskQueue {
  // The two flags are declared only, never emitted as class fields: a field here would put an
  // own `undefined` on every instance and hide a subclass that sets the flag with a getter.

  /**
   * Optional: the queue keeps the gate itself, at most one ACTIVE task per Resizer, media,
   * pipeline and queue, whatever variants each asks for:
   * - a task is active from `add()` until `complete()`, through its retries (`fail({ retryAt })`)
   *   and give-backs (`release()`);
   * - a dead task (`fail(task, 'dead', error, { cooldownMs })`) stays active until now +
   *   `cooldownMs`; the NEXT `add()` after that must take it over: store the new task as the
   *   active one (the dead one stops being the gate). A queue that keeps a dead task active
   *   blocks its media for good;
   * - while a task is active, `add()` retains additional canonical payloads and reports `added`;
   *   identical demand reports `in-flight` with its id and may include its complete payload.
   *   A claimed payload is a snapshot: additional demand must survive completion of that delivery
   *   and become claimable without another read;
   * - `findActive` returns the active task while it is pending or processing, and `[]` while a
   *   dead one cools down.
   *
   * Absent: `add()` stores every task it is given and never reports `in-flight`, and the queue
   * must store `gateOwner` with each task and hand it back unchanged from `claim()`: the core then
   * keeps the gate as a lock in the Resizer's LockStore, under that owner.
   */
  declare readonly gatesByTask?: true;

  /**
   * Optional: `claim()` honours `ClaimOptions.resizers` (it claims only tasks of those Resizers).
   * Absent: it may hand out any task.
   */
  declare readonly claimFilters?: true;

  /**
   * Retain the complete canonical payload, by insertion or durable union. `in-flight` means it
   * was already retained, or a dead task is cooling down; `unconfirmed` gives no storage verdict.
   * A broker without `gatesByTask` stores every task with its `gateOwner` and `gateKey`.
   * Cancellation is best effort: an abort or absent response does not prove a write did not land.
   */
  abstract add(
    task: NewTask,
    opts?: QueueOperationOptions,
  ): Promise<TaskAddResult>;

  /**
   * Atomically claim the oldest due task of `queue` for `leaseMs`: a waiting task whose retry time
   * has passed, or a task whose previous lease expired. Increments `attempts` and returns a new
   * `token`, or `null` when nothing is due.
   *
   * This is how a worker receives tasks; how the queue finds them is its own business. It may
   * return at once (the core then waits until idlePollMs has passed since the call) or wait for a
   * task first — a long poll, LISTEN/NOTIFY, a change stream. A waiting claim must:
   * - return (null) or throw promptly once `signal` aborts;
   * - claim only when called, never ahead: a prefetched task's lease would run out with no
   *   heartbeat for it;
   * - treat a notification as a hint to try the atomic claim, not as ownership: several workers
   *   may wake for one task, and only one claim wins.
   *
   * A queue with `claimFilters` claims only tasks of the Resizers in `opts.resizers`, when given.
   */
  abstract claim(
    queue: string,
    leaseMs: number,
    signal?: AbortSignal,
    opts?: ClaimOptions,
  ): Promise<ClaimedTask | null>;

  /** Extend the lease monotonically. `false` means ownership is lost; never shorten a newer lease. */
  abstract renew(
    task: ClaimedTask,
    leaseMs: number,
    opts?: QueueOperationOptions,
  ): Promise<boolean>;

  /**
   * Finish this claim. If additional durable demand arrived after its snapshot, make that demand
   * claimable again instead of retiring the task. Otherwise release its gate. `false`: lease lost.
   */
  abstract complete(
    task: ClaimedTask,
    opts?: QueueOperationOptions,
  ): Promise<boolean>;

  /**
   * Retry later (`{ retryAt }`; on a queue with `gatesByTask` the task stays active) or give up
   * (`'dead'`, keeping `error` for inspection; such a queue keeps the dead task as the gate for
   * `opts.cooldownMs`, see `gatesByTask`). If additional demand is made claimable instead of
   * dead-lettering it, call `opts.onContinued` before resolving `true`. `false`: lease lost.
   */
  abstract fail(
    task: ClaimedTask,
    next: { retryAt: Date } | 'dead',
    error: string,
    opts?: FailOptions,
  ): Promise<boolean>;

  /**
   * Optional: give a claimed task back unprocessed (the worker is shutting down, or the task is of
   * a Resizer it does not serve). It becomes claimable at once, and this delivery should not count
   * as an attempt; a backend that cannot take a delivery back (SQS counts receives) may still
   * count it. On a queue with `gatesByTask` the task stays active. `false` means the lease was
   * already lost. Without it the core retries a stopped task at once through `fail`, so the
   * delivery counts, and a task of a Resizer the worker does not serve fails with
   * RESIZE_NO_RESIZER (it retries, then dead-letters).
   */
  release?(task: ClaimedTask, opts?: QueueOperationOptions): Promise<boolean>;

  /**
   * Optional: the active tasks (pending or processing) of this Resizer, media, pipeline and
   * queue, each with the previews it covers; `[]` when there are none. A queue with `gatesByTask`
   * returns at most one, and `[]` while a dead task holds the gate. The Dispatcher reads it only
   * after an `in-flight` add without a payload snapshot: dispatch then accepts the variants the
   * active task holds. Omit when tasks can't be queried (e.g. SQS).
   */
  findActive?(
    query: {
      resizer: string;
      mediaId: string;
      pipeline: string;
      queue: string;
    },
    opts?: QueueOperationOptions,
  ): Promise<EnqueueReceipt[]>;

  /**
   * Optional: whether the queue name `queue` can be used here. Omit it to serve every name;
   * return false for a name this queue cannot carry.
   */
  servesQueue?(queue: string): boolean;

  /**
   * Optional: the task queue that carries `queue`, for a queue that routes names to several
   * backends (RoutingTaskQueue). Resolves undefined for a name it does not route; rejects when that
   * backend cannot be built. The core asks every per-queue question of the result: its
   * `gatesByTask`, `add`, `findActive`, `claim` and the rest, and whether the gate needs a lock
   * store. Any task queue with this method counts as a router (the core checks the method, never
   * the class); `servesQueue` must still answer at once, without building anything.
   */
  routeOf?(queue: string): Promise<TaskQueue | undefined>;

  /**
   * Optional: the timing of the queue name `queue`; missing values use the defaults
   * (defaultQueueOptions). The core reads it once per name, once it is valid: an invalid timing is
   * read again on that name's next use. A task queue with one timing for every name ignores the
   * argument.
   */
  getTiming?(queue: string): Partial<QueueTimingOptions> | undefined;

  /**
   * Optional: throw when this backend cannot keep `timing`, the complete timing the core uses for
   * the queue name `queue`. Asked by verify() and at worker start, also of a carrier whose timing
   * comes from its router.
   */
  checkTiming?(queue: string, timing: QueueTimingOptions): void;

  /** Optional startup check: throw when the queue cannot work (e.g. its model is not registered). */
  verify?(): void | Promise<void>;
}
