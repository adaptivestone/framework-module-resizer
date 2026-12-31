// Bounded enqueue for readAndQueue and ensure. Mongo retains a durable union in its active task;
// broker queues deduplicate identical canonical payloads with a payload gate, while distinct
// demand is always sent. Concurrent identical requests share one in-flight dispatch only.
import type { LockStore } from './contracts/locks.ts';
import type {
  NewTask,
  TaskAddResult,
  TaskQueue,
} from './contracts/taskQueue.ts';
import type { Coordination } from './coordination.ts';
import { ResizeError } from './errors.ts';
import { isModuleError, logNeverThrow, messageText } from './helpers/log.ts';
import { randomHex } from './helpers/random.ts';
import { canonicalizeVariants } from './images.ts';
import { payloadGateKey } from './lockKeys.ts';
import { queueIo } from './queueIo.ts';
import type { QueueTiming } from './timing.ts';
import type { MissingPreview, ResizeLogger } from './types.d.ts';

export interface DispatcherDeps {
  tasks: TaskQueue; // the Resizer's task queue
  locks: LockStore | undefined; // the gate locks, beside a task queue without gatesByTask
  coordination: Coordination; // the validated policy: a gate lock lasts gateTtlMs
  // The timing of a queue name (timingOf(tasks, queue)); throws when it is invalid. Its lease is
  // how long a call's gate lock is kept when the queue may or may not have stored the task (never
  // longer than gateTtlMs).
  timingOf: (queue: string) => QueueTiming;
  name: string; // the Resizer's name: part of every identity, gate key and task
  logger: ResizeLogger;
}

/** What to queue: variants of one media and pipeline, on one queue. */
export interface DispatchRequest {
  mediaId: string;
  pipeline: string;
  previews: MissingPreview[];
  queue: string;
}

/** What became of one requested variant. `reason` is an error code: the queue's own, if it has one. */
export type EnqueueOutcome =
  | { status: 'accepted'; taskId: string }
  | { status: 'unconfirmed'; reason: string; retryable: boolean };

/** One dispatch: the outcome of every variant, or the active task that may hold some of them. */
type DispatchOutcome =
  EnqueueOutcome | Extract<TaskAddResult, { status: 'in-flight' }>;

const unconfirmed = (reason: string, retryable = true): EnqueueOutcome => ({
  status: 'unconfirmed',
  reason,
  retryable,
});

const TASK_ADD_RESULT =
  "TaskAddResult ({ status: 'added', taskId } | { status: 'in-flight', taskId?, previews? } | { status: 'unconfirmed' })";

/** True for a result in one of the TaskAddResult shapes; an added task needs a non-empty id. */
function isTaskAddResult(result: unknown): result is TaskAddResult {
  if (typeof result !== 'object' || result === null || !('status' in result)) {
    return false;
  }
  if (result.status === 'added') {
    return (
      'taskId' in result &&
      typeof result.taskId === 'string' &&
      result.taskId.length > 0
    );
  }
  if (result.status === 'in-flight') {
    return (
      !('previews' in result) ||
      result.previews === undefined ||
      ('taskId' in result &&
        typeof result.taskId === 'string' &&
        result.taskId.trim().length > 0 &&
        Array.isArray(result.previews))
    );
  }
  return result.status === 'unconfirmed';
}

/** Queues missing variants for one Resizer. */
export class Dispatcher {
  readonly #deps: DispatcherDeps;
  readonly #dispatches = new Map<string, Promise<DispatchOutcome>>();
  // An add result in none of the TaskAddResult shapes is logged once, not on every read.
  #warnedInvalidAdd = false;

  constructor(deps: DispatcherDeps) {
    this.#deps = deps;
  }

  /**
   * Queue the variants of `req`: what became of each, in their order. Rejects only for a queue
   * name with invalid timing.
   */
  async enqueue(req: DispatchRequest): Promise<EnqueueOutcome[]> {
    const previews = canonicalizeVariants(req.previews);
    const key = JSON.stringify([
      req.mediaId,
      req.pipeline,
      req.queue,
      previews,
    ]);
    let dispatch = this.#dispatches.get(key);
    if (!dispatch) {
      dispatch = this.#dispatch({ ...req, previews }).finally(() =>
        this.#dispatches.delete(key),
      );
      this.#dispatches.set(key, dispatch);
    }
    const outcome = await dispatch;
    if (outcome.status !== 'in-flight') {
      return req.previews.map(() => outcome);
    }
    // The variants the active task holds with the same canonical payload are accepted. The rest
    // wait for it.
    const { taskId } = outcome;
    const payload = (variants: readonly MissingPreview[]) =>
      canonicalizeVariants(variants).map((variant) => JSON.stringify(variant));
    const held = new Set(payload(outcome.previews ?? []));
    return req.previews.map((variant) =>
      taskId !== undefined && held.has(payload([variant])[0])
        ? { status: 'accepted', taskId }
        : unconfirmed('RESIZE_TASK_IN_FLIGHT'),
    );
  }

  /**
   * One dispatch of a request with canonical variants. A name the task queue does not serve is
   * RESIZE_QUEUE_NOT_SERVED, and only then is its timing read, so such a name never enters the
   * timing cache. Neither that nor invalid timing takes a lock or calls `add`. The time limit
   * starts once the queue has loaded what it needs. A failure is logged, and its code is the
   * reason.
   */
  async #dispatch(req: DispatchRequest): Promise<DispatchOutcome> {
    const { tasks, timingOf, logger } = this.#deps;
    if (tasks.servesQueue && !tasks.servesQueue(req.queue)) {
      return unconfirmed('RESIZE_QUEUE_NOT_SERVED', false);
    }
    const timing = timingOf(req.queue);
    try {
      await tasks.prepare?.();
      return await queueIo(timing.enqueueTimeoutMs, (signal) =>
        this.#send(req, timing, signal),
      );
    } catch (error) {
      logNeverThrow(
        logger,
        `resize: queueing previews of media ${req.mediaId} failed`,
        error,
      );
      return isModuleError(error)
        ? unconfirmed(error.code, error.retryable)
        : unconfirmed('RESIZE_ENQUEUE_QUEUE_FAILED');
    }
  }

  /**
   * With gatesByTask it is one `add`. Without it, the gate is a lock: acquire the gate lock with a
   * fresh owner for gateTtlMs, then `add` the task carrying that owner. The lock, by outcome:
   * - held by another request: this call never had it;
   * - the acquire failed: it may still have committed, so shorten only this owner's lock;
   * - accepted: kept for gateTtlMs (a worker extends it once it claims the task), so no second task
   *   is queued;
   * - anything else (`unconfirmed`, a throw, an invalid result, an `in-flight` that such a queue
   *   never reports): the queue may still have stored the task (a lost response), so the lock is
   *   shortened to one lease of the request's queue, not released, and never kept longer than an
   *   accepted task's (min(leaseMs, gateTtlMs)). A stored task is claimed and its lock extended
   *   within that time; otherwise the lock lapses and a later read queues the task.
   */
  async #send(
    req: DispatchRequest,
    timing: QueueTiming,
    signal: AbortSignal,
  ): Promise<DispatchOutcome> {
    const { tasks, locks, coordination, name } = this.#deps;
    const task: NewTask = {
      resizer: name,
      queue: req.queue,
      mediaId: req.mediaId,
      pipeline: req.pipeline,
      previews: req.previews,
    };
    // Without gatesByTask there is a lock store: the Resizer refuses to build a Dispatcher
    // otherwise (RESIZE_LOCKS_REQUIRED).
    if (tasks.gatesByTask || !locks) {
      return this.#add(task, signal);
    }
    // A distinct durable payload must never be suppressed by an unrelated active task.
    const key = payloadGateKey(
      name,
      req.queue,
      req.mediaId,
      req.pipeline,
      req.previews,
    );
    const owner = randomHex();
    try {
      if (
        !(await locks.acquire(key, owner, coordination.gateTtlMs, { signal }))
      ) {
        return unconfirmed('RESIZE_ENQUEUE_LOCK_CONTENDED');
      }
    } catch (error) {
      // Cancellation can arrive after the acquire committed, before its response was received.
      // Only this owner's live lock can match, so an ambiguous acquire is safe to shorten too.
      await this.#shortenGate(locks, key, owner, timing);
      throw isModuleError(error)
        ? error
        : new ResizeError(
            `resize: the gate lock could not be acquired: ${messageText(error)}`,
            { code: 'RESIZE_ENQUEUE_LOCK_FAILED', cause: error },
          );
    }
    let outcome: DispatchOutcome | undefined;
    try {
      outcome = await this.#add(
        { ...task, gateOwner: owner, gateKey: key },
        signal,
      );
      return outcome;
    } finally {
      if (outcome?.status !== 'accepted') {
        await this.#shortenGate(locks, key, owner, timing);
      }
    }
  }

  /** A recovery write needs its own bounded budget after enqueue cancellation. */
  async #shortenGate(
    locks: LockStore,
    key: string,
    owner: string,
    timing: QueueTiming,
  ): Promise<void> {
    try {
      // `false` (the lock is gone) changes nothing.
      await queueIo(timing.enqueueTimeoutMs, (signal) =>
        locks.extend(
          key,
          owner,
          Math.min(timing.leaseMs, this.#deps.coordination.gateTtlMs),
          { signal },
        ),
      );
    } catch (err) {
      logNeverThrow(
        this.#deps.logger,
        `resize: the gate lock ${key} could not be shortened to one lease`,
        err,
      );
    }
  }

  /** `tasks.add(task)`. A result in none of the TaskAddResult shapes never counts as a task. */
  async #add(task: NewTask, signal: AbortSignal): Promise<DispatchOutcome> {
    signal.throwIfAborted();
    const result: unknown = await this.#deps.tasks.add(task, { signal });
    if (!isTaskAddResult(result)) {
      if (!this.#warnedInvalidAdd) {
        this.#warnedInvalidAdd = true;
        logNeverThrow(
          this.#deps.logger,
          `resize: Resizer '${this.#deps.name}' got an add result that is not a ${TASK_ADD_RESULT} — such a task is never counted as queued (a TaskQueue written for an older version of this module?)`,
          result,
        );
      }
      return unconfirmed('RESIZE_ENQUEUE_UNCONFIRMED', false);
    }
    switch (result.status) {
      case 'added':
        return { status: 'accepted', taskId: result.taskId };
      case 'in-flight':
        return result;
      case 'unconfirmed':
        return unconfirmed(
          result.causeCode || 'RESIZE_ENQUEUE_UNCONFIRMED',
          result.retryable !== false,
        );
    }
  }
}
