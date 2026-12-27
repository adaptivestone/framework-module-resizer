// Bounded enqueue for read and ensure. Mongo retains a durable union in its active task;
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
import { logNeverThrow } from './helpers/log.ts';
import { randomHex } from './helpers/random.ts';
import { canonicalizeVariants, getPreviewIdentity } from './images.ts';
import { payloadGateKey } from './lockKeys.ts';
import { queueIo } from './queueIo.ts';
import {
  carrierOf,
  type UnavailableReason,
  unavailableReason,
  unavailableText,
} from './routing.ts';
import type { QueueTiming } from './timing.ts';
import type {
  EnqueueReceipt,
  MissingPreview,
  PreviewScope,
  ResizeLogger,
} from './types.d.ts';

export interface DispatcherDeps {
  tasks: TaskQueue; // the Resizer's task queue; each call uses the carrier of its queue on it
  locks: LockStore | undefined; // the gate locks, beside a carrier without gatesByTask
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

interface EnqueueIssue {
  code:
    | 'RESIZE_ENQUEUE_NO_QUEUE'
    | 'RESIZE_ENQUEUE_LOCK_CONTENDED'
    | 'RESIZE_ENQUEUE_LOCK_FAILED'
    | 'RESIZE_ENQUEUE_QUEUE_FAILED'
    | 'RESIZE_ENQUEUE_UNCONFIRMED'
    | 'RESIZE_ENQUEUE_CONFIRM_FAILED'
    | 'RESIZE_ENQUEUE_VARIANT_CONFLICT'
    | 'RESIZE_TASK_IN_FLIGHT' // a task of this media, pipeline and queue is active or cooling down
    | 'RESIZE_PIPELINE_UNKNOWN' // the pipeline is not registered on this Resizer
    | 'RESIZE_QUEUE_NOT_SERVED';
  // The code of the error behind the issue when that code is not one of the above, e.g.
  // RESIZE_PEER_MISSING or a custom driver's code behind RESIZE_ENQUEUE_QUEUE_FAILED,
  // RESIZE_LOCKS_REQUIRED behind RESIZE_ENQUEUE_LOCK_FAILED, or what a task queue names behind
  // RESIZE_ENQUEUE_UNCONFIRMED (RESIZE_MONGO_MODEL_OUTDATED).
  causeCode?: string;
  message: string;
  retryable: boolean;
  previews: MissingPreview[];
}

export interface ConfirmedEnqueueResult {
  accepted: MissingPreview[];
  unconfirmed: MissingPreview[];
  tasks: EnqueueReceipt[];
  issues: EnqueueIssue[];
}

/** Ensure without a task queue (an inline-only Resizer): nothing is queued, and no retry helps. */
export function noQueueResult(
  previews: MissingPreview[],
): ConfirmedEnqueueResult {
  const canonical = canonicalizeVariants(previews);
  return {
    accepted: [],
    unconfirmed: canonical,
    tasks: [],
    issues: [
      {
        code: 'RESIZE_ENQUEUE_NO_QUEUE',
        message: 'no task queue is configured',
        retryable: false,
        previews: canonical,
      },
    ],
  };
}

/** What `add` on the carrier did: its result, a throw, or a result in none of the shapes. */
type AddOutcome =
  | TaskAddResult
  | { status: 'add-failed'; error: unknown } // `add` threw
  // `add` resolved something that is not a TaskAddResult; `stored`: its status still says
  // 'added' (e.g. with an empty task id), so the queue may hold the task.
  | { status: 'invalid'; stored: boolean };

/** What one dispatch did: the add result, or why nothing was added. */
type DispatchOutcome =
  | Exclude<AddOutcome, { status: 'in-flight' }>
  // Another task holds the gate; `carrier` is the backend to ask which variants it holds.
  | (Extract<TaskAddResult, { status: 'in-flight' }> & { carrier: TaskQueue })
  // Nothing carries the request's queue; `reason`, when the name's backend is unavailable.
  | { status: 'not-served'; reason: UnavailableReason | undefined }
  | { status: 'route-failed'; error: unknown } // the backend of the request's queue failed to build
  | { status: 'timing-invalid'; error: unknown } // the request's queue has invalid timing
  | { status: 'locks-missing' } // the carrier needs the gate lock and there is no lock store
  | { status: 'gate-held' } // another request holds the gate lock
  | { status: 'gate-failed'; error: unknown }; // the gate lock could not be acquired

/** Why a call on `queue` queues nothing when nothing carries that name. */
const notServed = (
  queue: string,
  reason: UnavailableReason | undefined,
): string =>
  `cannot queue to '${queue}': its task queue does not serve that queue (${reason ? unavailableText(reason) : 'a queue name it does not route'})`;

/** Why a call on `queue` queues nothing: its backend needs the gate lock and there is no store. */
const locksMissing = (queue: string, name: string): string =>
  `cannot queue to '${queue}': its backend has no gatesByTask, so the gate needs a lock store, and Resizer '${name}' has no \`locks\``;

// The issue codes ensure reports: a backend's build error with one of them keeps it; any other
// code travels in `causeCode`.
const ISSUE_CODES: ReadonlySet<string> = new Set(
  Object.keys({
    RESIZE_ENQUEUE_NO_QUEUE: true,
    RESIZE_ENQUEUE_LOCK_CONTENDED: true,
    RESIZE_ENQUEUE_LOCK_FAILED: true,
    RESIZE_ENQUEUE_QUEUE_FAILED: true,
    RESIZE_ENQUEUE_UNCONFIRMED: true,
    RESIZE_ENQUEUE_CONFIRM_FAILED: true,
    RESIZE_ENQUEUE_VARIANT_CONFLICT: true,
    RESIZE_TASK_IN_FLIGHT: true,
    RESIZE_PIPELINE_UNKNOWN: true,
    RESIZE_QUEUE_NOT_SERVED: true,
  } satisfies Record<EnqueueIssue['code'], true>),
);

function isIssueCode(code: string): code is EnqueueIssue['code'] {
  return ISSUE_CODES.has(code);
}

/**
 * The issue of a backend that failed to build, without its previews: an error of this package (by
 * its brand) keeps its code when it is an issue code, else the code is RESIZE_ENQUEUE_QUEUE_FAILED
 * and the error's code is `causeCode`; either way with the error's own `retryable`. Any other error
 * is RESIZE_ENQUEUE_QUEUE_FAILED and retryable.
 */
function routeFailureIssue(error: unknown): Omit<EnqueueIssue, 'previews'> {
  if (ResizeError.isResizeError(error)) {
    const { code, message, retryable } = error;
    return isIssueCode(code)
      ? { code, message, retryable }
      : {
          code: 'RESIZE_ENQUEUE_QUEUE_FAILED',
          causeCode: code,
          message,
          retryable,
        };
  }
  return {
    code: 'RESIZE_ENQUEUE_QUEUE_FAILED',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
  };
}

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
  // So is an `in-flight` without a task id from a queue that gates by task.
  #warnedIdlessInFlight = false;
  constructor(deps: DispatcherDeps) {
    this.#deps = deps;
  }

  /** Retain every requested canonical variant, with receipts for confirmed demand. */
  async enqueueConfirmed(
    req: DispatchRequest,
  ): Promise<ConfirmedEnqueueResult> {
    const { logger } = this.#deps;
    const { mediaId } = req;
    const scope = this.#scope(req);
    const groups = groupVariants(req.previews, scope);
    const requested = [...groups.unique.values()];
    // Two payloads for one identity: neither can be confirmed, so neither joins the task.
    const conflicts = [...groups.conflicts.values()].flat();
    const issues: EnqueueIssue[] = [];
    if (conflicts.length > 0) {
      issues.push({
        code: 'RESIZE_ENQUEUE_VARIANT_CONFLICT',
        message:
          'multiple variant payloads share one preview identity; none can be confirmed safely',
        retryable: false,
        previews: conflicts,
      });
    }
    if (requested.length === 0) {
      return { accepted: [], unconfirmed: conflicts, tasks: [], issues };
    }

    // Nothing confirmed: every requested variant unconfirmed, with one issue.
    const failed = (
      issue: Omit<EnqueueIssue, 'previews'>,
    ): ConfirmedEnqueueResult => ({
      accepted: [],
      unconfirmed: [...requested, ...conflicts],
      tasks: [],
      issues: [...issues, { ...issue, previews: requested }],
    });
    const none = (
      code: EnqueueIssue['code'],
      message: string,
      retryable = true,
    ): ConfirmedEnqueueResult => failed({ code, message, retryable });

    const outcome = await this.#dispatch(req, requested);
    switch (outcome.status) {
      case 'added':
        return {
          accepted: requested,
          unconfirmed: conflicts,
          tasks: [{ taskId: outcome.taskId, previews: requested }],
          issues,
        };
      case 'not-served':
        return none(
          'RESIZE_QUEUE_NOT_SERVED',
          notServed(req.queue, outcome.reason),
          false,
        );
      case 'route-failed':
        // No ensure advice here: the error says itself whether a retry can help.
        return failed(routeFailureIssue(outcome.error));
      case 'locks-missing':
        return failed({
          code: 'RESIZE_ENQUEUE_LOCK_FAILED',
          causeCode: 'RESIZE_LOCKS_REQUIRED',
          message: locksMissing(req.queue, this.#deps.name),
          retryable: false,
        });
      case 'timing-invalid':
        throw outcome.error;
      case 'in-flight':
        return this.#confirmActive(
          outcome.carrier,
          req,
          requested,
          conflicts,
          issues,
          outcome.carrier.gatesByTask &&
            outcome.taskId !== undefined &&
            outcome.previews !== undefined
            ? { taskId: outcome.taskId, previews: outcome.previews }
            : undefined,
        );
      case 'unconfirmed':
        return failed({
          code: 'RESIZE_ENQUEUE_UNCONFIRMED',
          ...(typeof outcome.causeCode === 'string'
            ? { causeCode: outcome.causeCode }
            : {}),
          message: 'the task queue did not confirm the task',
          retryable: outcome.retryable !== false,
        });
      case 'add-failed':
        logNeverThrow(
          logger,
          `resize ensure: adding the task threw for media ${mediaId}`,
          outcome.error,
        );
        return failed({
          code: 'RESIZE_ENQUEUE_QUEUE_FAILED',
          ...(ResizeError.isResizeError(outcome.error)
            ? { causeCode: outcome.error.code }
            : {}),
          message: 'adding the task failed; outcome is unconfirmed',
          retryable: true,
        });
      case 'gate-held':
        return none(
          'RESIZE_ENQUEUE_LOCK_CONTENDED',
          "the gate lock of this media, pipeline and queue is held: a task of theirs is queued, running or waiting for a retry, or a dead task's cooldown runs",
        );
      case 'gate-failed':
        logNeverThrow(
          logger,
          `resize ensure: the gate lock of media ${mediaId} could not be acquired`,
          outcome.error,
        );
        return none(
          'RESIZE_ENQUEUE_LOCK_FAILED',
          'the gate lock could not be acquired',
        );
      case 'invalid':
        return none(
          'RESIZE_ENQUEUE_UNCONFIRMED',
          `the task queue resolved an add result that is not a ${TASK_ADD_RESULT}; it is never counted as queued`,
          false,
        );
    }
  }

  /** The identity scope of a request: this Resizer and the request's pipeline. */
  #scope(req: DispatchRequest): PreviewScope {
    return { resizer: this.#deps.name, pipeline: req.pipeline };
  }

  /**
   * One dispatch of `variants` (canonical, one per identity) for the request's media, pipeline and
   * queue. First the carrier of the queue name: a backend that fails to build is `route-failed`,
   * a name nothing carries is `not-served` (with the name's unavailable reason, if any), and only
   * then is its timing read, so a name that is not served never enters the timing cache; invalid
   * timing is `timing-invalid`. None of them takes a lock or calls `add`.
   * On a carrier with gatesByTask it is one `add`. Without it, the gate is a lock: with no lock
   * store that is `locks-missing`; else acquire the gate lock with a fresh owner for gateTtlMs,
   * then `add` the task carrying that owner. The lock, by outcome:
   * - held by another request: this call never had it;
   * - the acquire failed: it may still have committed, so shorten only this owner's lock;
   * - `added`, even with an unusable task id: kept for gateTtlMs (a worker extends it once it
   *   claims the task), so no second task is queued;
   * - anything else (`unconfirmed`, a throw, an invalid result, an `in-flight` that such a queue
   *   never reports): the queue may still have stored the task (a lost response), so the lock is
   *   shortened to one lease of the request's queue, not released, and never kept longer than an
   *   added task's (min(leaseMs, gateTtlMs)). A stored task is claimed and its lock extended within
   *   that time; otherwise the lock lapses and a later read queues the task, unless the add was
   *   `unconfirmed` with `retryable: false`: calling again cannot help until someone fixes what
   *   `causeCode` names.
   * An `in-flight` outcome carries the carrier, which ensure asks for the active task unless add
   * supplied its complete runnable payload. Never rejects.
   */
  async #dispatch(
    req: DispatchRequest,
    variants: MissingPreview[],
  ): Promise<DispatchOutcome> {
    const key = JSON.stringify([
      req.mediaId,
      req.pipeline,
      req.queue,
      canonicalizeVariants(variants),
    ]);
    const pending = this.#dispatches.get(key);
    if (pending) {
      return pending;
    }
    const dispatch = this.#dispatchBounded(req, variants);
    this.#dispatches.set(key, dispatch);
    try {
      return await dispatch;
    } finally {
      if (this.#dispatches.get(key) === dispatch) {
        this.#dispatches.delete(key);
      }
    }
  }

  async #dispatchBounded(
    req: DispatchRequest,
    variants: MissingPreview[],
  ): Promise<DispatchOutcome> {
    if (this.#deps.tasks.servesQueue?.(req.queue) === false) {
      return {
        status: 'not-served',
        reason: unavailableReason(this.#deps.tasks, req.queue),
      };
    }
    let budget: number;
    try {
      budget = this.#deps.timingOf(req.queue).enqueueTimeoutMs ?? 250;
    } catch (error) {
      return { status: 'timing-invalid', error };
    }
    try {
      return await queueIo(budget, (signal) =>
        this.#dispatchWithin(req, variants, signal),
      );
    } catch (error) {
      return { status: 'add-failed', error };
    }
  }

  async #dispatchWithin(
    req: DispatchRequest,
    variants: MissingPreview[],
    signal: AbortSignal,
  ): Promise<DispatchOutcome> {
    const { tasks, locks, coordination, name } = this.#deps;
    let carrier: TaskQueue | undefined;
    try {
      carrier = await carrierOf(tasks, req.queue);
      signal.throwIfAborted();
    } catch (error) {
      return { status: 'route-failed', error };
    }
    if (!carrier) {
      return {
        status: 'not-served',
        reason: unavailableReason(tasks, req.queue),
      };
    }
    let timing: QueueTiming;
    try {
      timing = this.#deps.timingOf(req.queue);
    } catch (error) {
      return { status: 'timing-invalid', error };
    }
    const task: NewTask = {
      resizer: name,
      queue: req.queue,
      mediaId: req.mediaId,
      pipeline: req.pipeline,
      previews: canonicalizeVariants(variants),
    };
    // An in-flight add names the carrier, for confirmation when it supplied no payload snapshot.
    const routed = (outcome: AddOutcome): DispatchOutcome =>
      outcome.status === 'in-flight' ? { ...outcome, carrier } : outcome;
    if (carrier.gatesByTask) {
      const outcome = await this.#add(carrier, task, signal);
      // Rare by design (the gate changed hands while add ran), constant when a unique index on the
      // gate keys lacks its partial filter: every add after a completed task then meets that row.
      if (
        outcome.status === 'in-flight' &&
        outcome.taskId === undefined &&
        !this.#warnedIdlessInFlight
      ) {
        this.#warnedIdlessInFlight = true;
        logNeverThrow(
          this.#deps.logger,
          `resize enqueue: the task queue of Resizer '${name}' reported a task in flight without its id; if this repeats, the gate index may lack its partial filter — see RESIZE_MONGO_INDEX_MISSING`,
          undefined,
          'warn',
        );
      }
      return routed(outcome);
    }
    if (!locks) {
      return { status: 'locks-missing' };
    }
    // A distinct durable payload must never be suppressed by an unrelated active task.
    const key = payloadGateKey(
      name,
      req.queue,
      req.mediaId,
      req.pipeline,
      task.previews,
    );
    const owner = randomHex();
    try {
      if (
        !(await locks.acquire(key, owner, coordination.gateTtlMs, { signal }))
      ) {
        return { status: 'gate-held' };
      }
    } catch (error) {
      // Cancellation can arrive after the acquire committed, before its response was received.
      // Only this owner's live lock can match, so an ambiguous acquire is safe to shorten too.
      await this.#shortenGate(locks, key, owner, timing);
      return { status: 'gate-failed', error };
    }
    const outcome = await this.#add(
      carrier,
      { ...task, gateOwner: owner, gateKey: key },
      signal,
    );
    const stored =
      outcome.status === 'added' ||
      (outcome.status === 'invalid' && outcome.stored);
    if (!stored) {
      // Maybe stored: keep the gate for one lease instead of opening it (see above). `false` (the
      // lock is gone) changes nothing.
      await this.#shortenGate(locks, key, owner, timing);
    }
    return routed(outcome);
  }

  /** A recovery write needs its own bounded budget after enqueue cancellation. */
  async #shortenGate(
    locks: LockStore,
    key: string,
    owner: string,
    timing: QueueTiming,
  ): Promise<void> {
    try {
      await queueIo(timing.enqueueTimeoutMs ?? 250, (signal) =>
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
        `resize enqueue: failed to shorten the gate lock ${key} to one lease`,
        err,
      );
    }
  }

  /** `carrier.add(task)`: its result, a throw, or a result in none of the TaskAddResult shapes. */
  async #add(
    carrier: TaskQueue,
    task: NewTask,
    signal: AbortSignal,
  ): Promise<AddOutcome> {
    let result: unknown;
    try {
      signal.throwIfAborted();
      result = await carrier.add(task, { signal });
    } catch (error) {
      return { status: 'add-failed', error };
    }
    if (isTaskAddResult(result)) {
      return result;
    }
    if (!this.#warnedInvalidAdd) {
      this.#warnedInvalidAdd = true;
      logNeverThrow(
        this.#deps.logger,
        `resize enqueue: Resizer '${this.#deps.name}' got an add result that is not a ${TASK_ADD_RESULT} — such a task is never counted as queued (a TaskQueue written for an older version of this module?)`,
        result,
      );
    }
    const stored =
      typeof result === 'object' &&
      result !== null &&
      'status' in result &&
      result.status === 'added';
    return { status: 'invalid', stored };
  }

  /**
   * After an `in-flight` add: accept the variants the active task holds with the same canonical
   * payload, with that task as their receipt. A requested identity for which the active task holds
   * two payloads is a conflict; the rest wait for the active task (RESIZE_TASK_IN_FLIGHT). The
   * carrier of the request's queue is asked, not a router over it. Without its findActive, or
   * when it finds no active task (a dead one that is cooling down), nothing is accepted. A complete
   * snapshot from add uses the same matching below without another read.
   */
  async #confirmActive(
    carrier: TaskQueue,
    req: DispatchRequest,
    requested: MissingPreview[],
    conflicts: MissingPreview[],
    issues: EnqueueIssue[],
    snapshot?: EnqueueReceipt,
  ): Promise<ConfirmedEnqueueResult> {
    const { name, logger } = this.#deps;
    const { mediaId, pipeline, queue } = req;
    const scope = this.#scope(req);
    const unresolved = new Map(
      requested.map((preview) => [identityOf(scope, preview), preview]),
    );
    const receipts: EnqueueReceipt[] = [];
    const receiptConflicts = new Map<string, MissingPreview>();
    let active = snapshot ? [snapshot] : undefined;
    if (active === undefined && carrier.findActive) {
      const findActive = carrier.findActive.bind(carrier);
      try {
        const budget = this.#deps.timingOf(req.queue).enqueueTimeoutMs ?? 250;
        active = await queueIo(budget, (signal) =>
          findActive(
            {
              resizer: name,
              mediaId,
              pipeline,
              queue,
            },
            { signal },
          ),
        );
      } catch (error) {
        logNeverThrow(
          logger,
          `resize ensure: active-task confirmation failed for media ${mediaId}`,
          error,
        );
        return {
          accepted: [],
          unconfirmed: [...requested, ...conflicts],
          tasks: [],
          issues: [
            ...issues,
            {
              code: 'RESIZE_ENQUEUE_CONFIRM_FAILED',
              message: 'the task queue could not confirm active task coverage',
              retryable: true,
              previews: requested,
            },
          ],
        };
      }
    }
    if (active) {
      const unresolvedByPayload = new Map(
        [...unresolved].map(([identity, preview]) => [
          variantPayloadKey(preview),
          { identity, preview },
        ]),
      );
      for (const receipt of active) {
        if (
          typeof receipt.taskId !== 'string' ||
          receipt.taskId.trim().length === 0
        ) {
          continue;
        }
        // Inspect the complete receipt before matching any requested payload. Filtering to the
        // requested payload first would hide a second payload that makes the identity ambiguous
        // in the active task.
        // A durable union can contain the same logical identity for multiple source/recipe
        // generations. Only payloads for the requested generation can conflict with each other.
        const relevant = (receipt.previews ?? []).filter((preview) => {
          const requested = unresolved.get(identityOf(scope, preview));
          return requested && epochKey(preview) === epochKey(requested);
        });
        const receiptGroups = groupVariants(relevant, scope);
        for (const identity of receiptGroups.conflicts.keys()) {
          const preview = unresolved.get(identity);
          if (preview && !receiptConflicts.has(identity)) {
            receiptConflicts.set(identity, preview);
          }
        }
        const covered: MissingPreview[] = [];
        for (const preview of receiptGroups.unique.values()) {
          const match = unresolvedByPayload.get(variantPayloadKey(preview));
          if (match) {
            unresolved.delete(match.identity);
            unresolvedByPayload.delete(variantPayloadKey(preview));
            covered.push(match.preview);
          }
        }
        if (covered.length > 0) {
          receipts.push({ taskId: receipt.taskId, previews: covered });
        }
      }
    }

    // A receipt conflict counts only while no other receipt covered the identity.
    const conflicting = [...receiptConflicts]
      .filter(([identity]) => unresolved.has(identity))
      .map(([, preview]) => preview);
    const waiting = [...unresolved]
      .filter(([identity]) => !receiptConflicts.has(identity))
      .map(([, preview]) => preview);
    const result: ConfirmedEnqueueResult = {
      accepted: requested.filter(
        (preview) => !unresolved.has(identityOf(scope, preview)),
      ),
      unconfirmed: [...unresolved.values(), ...conflicts],
      tasks: receipts,
      issues: [...issues],
    };
    if (conflicting.length > 0) {
      result.issues.push({
        code: 'RESIZE_ENQUEUE_VARIANT_CONFLICT',
        message:
          'multiple active-task payloads share one preview identity; none can be confirmed safely',
        retryable: false,
        previews: conflicting,
      });
    }
    if (waiting.length > 0) {
      result.issues.push({
        code: 'RESIZE_TASK_IN_FLIGHT',
        message:
          'a task for this media, pipeline and queue is active, or cooling down after a dead-letter; a read after it finishes queues these',
        retryable: true,
        previews: waiting,
      });
    }
    return result;
  }
}

function identityOf(scope: PreviewScope, preview: MissingPreview): string {
  return getPreviewIdentity(scope, preview.sizeKey, preview.format);
}

function variantPayloadKey(variant: MissingPreview): string {
  return JSON.stringify(canonicalizeVariants([variant])[0]);
}

function epochKey(variant: MissingPreview): string {
  return JSON.stringify([
    variant.recipe,
    variant.sourceRevision,
    variant.generation,
  ]);
}

interface VariantGroups {
  unique: Map<string, MissingPreview>;
  conflicts: Map<string, MissingPreview[]>;
}

/**
 * Canonicalize a complete payload before grouping it by preview identity. Exact duplicate
 * payloads are harmless; different payloads sharing an identity are not safe to confirm.
 */
function groupVariants(
  variants: readonly MissingPreview[],
  scope: PreviewScope,
): VariantGroups {
  const grouped = new Map<string, MissingPreview[]>();
  for (const preview of canonicalizeVariants(variants)) {
    const identity = identityOf(scope, preview);
    const group = grouped.get(identity);
    if (group) {
      group.push(preview);
    } else {
      grouped.set(identity, [preview]);
    }
  }

  const unique = new Map<string, MissingPreview>();
  const conflicts = new Map<string, MissingPreview[]>();
  for (const [identity, previews] of grouped) {
    if (previews.length === 1) {
      unique.set(identity, previews[0]);
    } else {
      conflicts.set(identity, previews);
    }
  }
  return { unique, conflicts };
}
