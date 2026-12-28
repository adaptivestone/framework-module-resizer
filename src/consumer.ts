// The worker loop, the same for every TaskQueue backend: claiming (the served Resizers' tasks only,
// on a queue that filters claims), the lease heartbeat, the task timeout, giving tasks back (at
// shutdown, and tasks the worker does not accept), the retry policy (backoff, dead-lettering after
// maxAttempts, non-retryable errors), the dead-letter cooldown, the gate lock of a queue without
// gatesByTask, task events, and the metrics of claims and task outcomes. Backends only implement
// the atomic TaskQueue operations. The host logger is called only through logNeverThrow, so a
// logger that throws never stops the loop. A task's failure is logged here, whatever the metrics
// sink is. A thrown value may be host code, so it is read only through the guarded helpers of
// helpers/log.ts: it cannot stop the loop, and the module's own line is always one line. The stack
// of an unexpected error follows that line as the logger prints it, so later lines are not ours. A
// task observer is host code too: the loop waits for it up to a bound (OBSERVER_STOP_GRACE_MS).
import { defaultCoordination } from './config/resize.ts';
import type { LockStore } from './contracts/locks.ts';
import type { ResizeMetrics } from './contracts/metrics.ts';
import type {
  ClaimedTask,
  ClaimOptions,
  LeasedTask,
  TaskEvent,
  TaskEventHandler,
  TaskQueue,
} from './contracts/taskQueue.ts';
import type { TaskCoordination } from './coordination.ts';
import { ResizeError } from './errors.ts';
import {
  causeText,
  codeText,
  isModuleError,
  logNeverThrow,
  notRetryable,
} from './helpers/log.ts';
import { MAX_TIMER_MS, sleep } from './helpers/sleep.ts';
import { gateKey } from './lockKeys.ts';
import { errorCodeLabel } from './metrics.ts';
import { queueIo } from './queueIo.ts';
import type { QueueTiming } from './timing.ts';
import type { QueueTimingOptions, ResizeLogger } from './types.d.ts';

/** Retry delay after `attempts` deliveries: `min(max, base * 2 ** (attempts - 1))`. */
export function backoffMs(
  attempts: number,
  timing: QueueTimingOptions,
): number {
  const { base, max } = timing.retryBackoffMs;
  return Math.min(max, base * 2 ** (Math.max(1, attempts) - 1));
}

/** The task as observers and handlers see it: with its delivery count, without the lease token. */
function toLeasedTask(task: ClaimedTask): LeasedTask {
  return {
    taskId: task.taskId,
    resizer: task.resizer,
    queue: task.queue,
    mediaId: task.mediaId,
    pipeline: task.pipeline,
    previews: task.previews,
    attempts: task.attempts,
  };
}

// Why a task is dead, for its log line. The order is the order of `dead` in #finish.
function deadReason(error: unknown, forceDead: boolean | undefined): string {
  if (forceDead) {
    return 'delivered more often than maxAttempts';
  }
  return notRetryable(error) ? 'not retryable' : 'last attempt';
}

export interface ConsumerDeps {
  tasks: TaskQueue;
  timing: QueueTiming; // the consumed queue name's complete timing (timingOf)
  // Optional, must not throw: whether this worker runs `task` (default: every task). A task it
  // does not accept is never handled: it goes back unprocessed for another worker (holding its
  // gate lock, when coordinationOf gives one, as a task given back does), before the maxAttempts
  // check, so it is never dead-lettered here, and the loop waits idlePollMs before its next claim,
  // so a queue that holds only such tasks is not claimed in a tight loop.
  accepts?: (task: LeasedTask) => boolean;
  // Runs one task: resolving completes it, rejecting fails it. A numeric `rendered` on the result
  // goes on the task's completed outcome. `signal` aborts on a lost lease, a timeout or the
  // shutdown; `stop` is run()'s signal, the shutdown alone; `detached` aborts at the stop deadline
  // (stopGraceMs), and never without it. After that deadline the loop waits for nothing more: a
  // handler still running then is detached, and its delivery gets no queue or gate call.
  handle: (
    task: LeasedTask,
    opts: { signal: AbortSignal; stop?: AbortSignal; detached?: AbortSignal },
  ) => Promise<unknown>;
  // Awaited after each task's end, up to a bound (OBSERVER_STOP_GRACE_MS).
  events?: TaskEventHandler;
  observerStopGraceMs?: number; // for tests only, default OBSERVER_STOP_GRACE_MS
  logger: ResizeLogger;
  // Optional: the Resizers this worker serves, passed to every claim, so a queue that filters
  // claims hands out only their tasks.
  resizers?: readonly string[];
  // Optional, must not throw: the coordination of the task's Resizer, read once for each claimed
  // task: the cooldown its dead-letter gets, the gateTtlMs a task given back keeps its gate lock
  // for, and the lock store that holds its gate lock on a queue without gatesByTask. Undefined, or
  // absent: the default cooldown and no gate lock.
  coordinationOf?: (task: LeasedTask) => TaskCoordination | undefined;
  // Optional, must not throw: the metrics sink of the task's Resizer, where its claim wait and its
  // outcome are recorded. Undefined, or absent: nothing is recorded for the task.
  metricsOf?: (task: LeasedTask) => ResizeMetrics | undefined;
  // Optional: the stop deadline, in ms after run()'s signal aborts. Every wait after the stop ends
  // by then, apart from a task's observers (OBSERVER_STOP_GRACE_MS): a queue call not answered is
  // left to its lease, and a handler still running is detached. Unset: no deadline.
  stopGraceMs?: number;
}

// The queue a claimed task was claimed from and when (performance.now()): its outcome's `queue`
// label and the start of its run time. `stop`: its loop's stop, which cuts the wait for its
// observers.
interface ClaimStart {
  queue: string;
  start: number;
  stop: AbortSignal;
}

// The `outcome` label of a task event on the metrics sink.
const OUTCOMES: Record<TaskEvent, string> = {
  completed: 'completed',
  failed: 'failed',
  deadLettered: 'dead',
};

// The gate lock of a task on a queue without gatesByTask. Such a queue cannot tell that a task of
// the same Resizer, media, pipeline and queue is already active, so the Dispatcher takes a lock in
// the Resizer's LockStore when it queues one, under an owner that travels with the task
// (`gateOwner`).
// The Consumer keeps that lock for as long as the task can still run: one lease and one heartbeat
// interval when the task starts and on every heartbeat (so a redelivery after a crash still finds
// it), the backoff plus one lease after a retry, the cooldown after a dead-letter, gateTtlMs after
// a give-back (as a freshly queued task holds it); it releases the lock once the task is
// completed. When an extend finds the lock lapsed (`false`) while the task runs, or for a retry
// or a cooldown hold, the Consumer takes it back once under the task's owner (`acquire`), which
// succeeds only while nobody else holds it: a lock another request took over stays theirs. A
// give-back only extends it. Once a task's lease is known to be lost (a renewal still in flight
// when the task ends is awaited first), or the task was detached at the stop deadline, the
// Consumer makes no call for it at all: no terminal call, no gate call, no event. Every call is
// best effort: a failure is logged, and neither changes the task's outcome or its events. A call
// that has not answered within the gate bound (min(leaseMs, 30 s)) counts as failed, and a task's
// end waits for its gate calls for at most one bound in all, so a hanging lock store never holds a
// task, the loop or the shutdown longer. After the stop deadline (ConsumerDeps.stopGraceMs) the
// Consumer waits for no call at all.
//
// Order: the gate calls made while a task runs go one after another, and the task's final gate
// action (the release, or the retry, cooldown or give-back hold) comes after them, so it lands
// last. When the end stops waiting for a call that has not answered (a slow lock store), that call
// may still land after the final action and undo it (cut a cooldown short, re-create a released
// lock). So a call of the running phase that answers after the final action has started is
// followed by the final action again, once per such call, itself bounded and best effort.
interface GateLock {
  locks: LockStore;
  key: string;
  owner: string;
  gateTtlMs: number; // the hold of a task given back
}

// Consecutive claim failures wait idlePollMs × 2^(n-1), up to this many idlePollMs, so a down
// database is not hit (and logged) by every worker every idlePollMs.
const MAX_CLAIM_ERROR_BACKOFF = 10;

// The longest wait for the lock store, whatever the lease: see GateLock.
const MAX_GATE_WAIT_MS = 30_000;

// A gate call that has not answered in time.
const TIMED_OUT = Symbol('timed out');

// How far past its deadline's monotonic twin a gate wait may last: the ~1 ms lag
// between the timer clock and Date.now() is re-armed away, and a wall clock that stepped back (an
// NTP correction, a VM resume) costs at most this much more, not the size of the step.
const MAX_CLOCK_LAG_MS = 1_000;

/**
 * The end of a wait, taken once and shared by every wait that must end with it: `wall` on
 * Date.now(), and its twin `mono` on performance.now().
 */
export interface GateDeadline {
  wall: number;
  mono: number;
}

/** A GateDeadline `ms` from now. */
export function gateDeadlineIn(ms: number): GateDeadline {
  return { wall: Date.now() + ms, mono: performance.now() + ms };
}

/**
 * What is left of `deadline` in ms: until Date.now() reaches `wall`, or performance.now() reaches
 * `mono` plus MAX_CLOCK_LAG_MS, whichever comes first (may be negative).
 */
function msLeft(deadline: GateDeadline): number {
  return Math.min(
    deadline.wall - Date.now(),
    deadline.mono + MAX_CLOCK_LAG_MS - performance.now(),
  );
}

/**
 * Resolves with TIMED_OUT once Date.now() has reached `deadline.wall`, or once performance.now()
 * has reached `deadline.mono` plus MAX_CLOCK_LAG_MS, whichever comes first (after one timer turn
 * at least, so an answer already there wins); `cancel` stops it. Timers run on another clock than
 * Date.now(), so a timer may fire a little before Date.now() gets there: it is then armed again
 * for what is left, and a wait never leaves a sliver of its deadline to the next. A wall clock that
 * stops or steps back ends the wait by the monotonic twin instead, and since every wait that shares
 * a deadline shares that twin, a step gives none of them a new budget.
 * `unref`: the timer does not keep the process alive. `cut`: it also resolves with TIMED_OUT once
 * `cut` aborts (after one timer turn when it already has, so an answer already there wins); with
 * no `deadline`, only `cut` ends it. `cancel` also stops listening to `cut`.
 */
export function untilDeadline(
  deadline: GateDeadline | undefined,
  unref = false,
  cut?: AbortSignal,
): { late: Promise<typeof TIMED_OUT>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCut: (() => void) | undefined;
  const late = new Promise<typeof TIMED_OUT>((resolve) => {
    const arm = (ms: number, fire: () => void) => {
      timer = setTimeout(fire, ms);
      if (unref) {
        timer.unref?.();
      }
    };
    const untilWall = (end: GateDeadline) =>
      arm(Math.max(1, msLeft(end)), () =>
        msLeft(end) <= 0 ? resolve(TIMED_OUT) : untilWall(end),
      );
    if (cut?.aborted) {
      arm(1, () => resolve(TIMED_OUT));
      return;
    }
    if (cut) {
      onCut = () => resolve(TIMED_OUT);
      cut.addEventListener('abort', onCut, { once: true });
    }
    if (deadline) {
      untilWall(deadline);
    }
  });
  return {
    late,
    cancel: () => {
      clearTimeout(timer);
      if (onCut) {
        cut?.removeEventListener('abort', onCut);
      }
    },
  };
}

// The gate calls of one task run (see GateLock): once the final gate action has started, the
// action (`final`) and how to make it again (`again`), for a running call that answers later;
// `leaseLost` once a renewal reported the lease lost, after which nothing is made again.
interface GateRun {
  lease?: AbortSignal;
  terminal?: boolean;
  final?: Promise<void>;
  again?: () => Promise<void>;
  leaseLost?: boolean;
}

// How a gate call is made: `run` marks a call of a task's running phase (see GateLock);
// `detached` one nobody awaits (a final action made again), whose wait must not keep the process
// alive once the worker has stopped.
interface GateCallOptions {
  run?: GateRun;
  detached?: boolean;
}

// The retake rules of a hold made after the task ended: a retry or cooldown hold takes a lapsed
// lock back, a give-back only extends it (see #giveBack).
const always = () => true;
const never = () => false;

const nothing = () => {};

// A task's observers are awaited in order, before the next task, for at most its queue's
// taskTimeoutMs: one that never settles must not stop the loop, starve the other Resizers on it, or
// keep the worker from flushing its metrics and logging its stop. Once the loop is stopping they
// get at most this long, after the later of the stop and the start of their wait: a stop that came
// long before the task ended must not take their time away, and a deploy must not wait out
// taskTimeoutMs for them. So a stop adds at most this per loop after the running handler ends. A
// tap past the bound keeps running beside the next task, since nothing can cancel host code.
export const OBSERVER_STOP_GRACE_MS = 5_000;

/**
 * The wait after `failures` failed claims in a row. A valid idlePollMs fits a timer, but its
 * multiple may not.
 */
export function claimRetryDelayMs(
  idlePollMs: number,
  failures: number,
): number {
  return Math.min(
    idlePollMs * Math.min(2 ** (failures - 1), MAX_CLAIM_ERROR_BACKOFF),
    MAX_TIMER_MS,
  );
}

export class Consumer {
  readonly #deps: ConsumerDeps;
  // How long one gate call, or all the gate calls at a task's end, may take (see GateLock).
  readonly #gateWaitMs: number;
  readonly #observerGraceMs: number;
  // The stop deadline of the run (see ConsumerDeps.stopGraceMs): it aborts stopGraceMs after the
  // stop, and never without stopGraceMs. Set at the top of run(): a Consumer runs one loop.
  #cut: AbortSignal = new AbortController().signal;

  constructor(deps: ConsumerDeps) {
    this.#deps = deps;
    this.#gateWaitMs = Math.min(deps.timing.leaseMs, MAX_GATE_WAIT_MS);
    this.#observerGraceMs = deps.observerStopGraceMs ?? OBSERVER_STOP_GRACE_MS;
  }

  /**
   * Consume `queue` until `signal` aborts: the current task finishes, or goes back to the queue
   * unprocessed if the stop aborted it; then it returns. When nothing is due the loop waits until
   * idlePollMs has passed since the claim started, so a claim that already waited (a long poll)
   * is retried at once. A storage hiccup never kills the loop: it is logged and retried with a
   * growing delay that resets after the next successful claim. With stopGraceMs, no wait after the
   * stop outlasts its deadline (see ConsumerDeps.stopGraceMs).
   */
  async run(queue: string, signal: AbortSignal): Promise<void> {
    const {
      tasks,
      timing,
      accepts,
      resizers,
      coordinationOf,
      metricsOf,
      logger,
      stopGraceMs,
    } = this.#deps;
    const { leaseMs, idlePollMs, maxAttempts } = timing;
    const claimOptions: ClaimOptions | undefined = resizers
      ? { resizers }
      : undefined;
    const cut = new AbortController();
    this.#cut = cut.signal;
    let cutTimer: ReturnType<typeof setTimeout> | undefined;
    const startCut = () => {
      cutTimer = setTimeout(() => cut.abort(), stopGraceMs);
    };
    if (stopGraceMs !== undefined) {
      if (signal.aborted) {
        startCut();
      } else {
        signal.addEventListener('abort', startCut, { once: true });
      }
    }
    let claimFailures = 0;
    // The start of the wait a claimed task records: the loop's start, then the end of each claimed
    // task. Empty polls and failed claims are part of the wait.
    let waitStart = performance.now();
    try {
      while (!signal.aborted) {
        let task: ClaimedTask | null;
        // The monotonic clock: a wall clock stepped back during the claim must not lengthen the
        // wait.
        const claimStarted = performance.now();
        try {
          const claimed = await this.#untilCut('claiming a task', (ioSignal) =>
            tasks.claim(
              queue,
              leaseMs,
              AbortSignal.any([signal, ioSignal]),
              claimOptions,
            ),
          );
          if (claimed === TIMED_OUT) {
            break;
          }
          task = claimed;
        } catch (err) {
          if (signal.aborted) {
            break;
          }
          claimFailures += 1;
          const waitMs = claimRetryDelayMs(idlePollMs, claimFailures);
          logNeverThrow(
            logger,
            `resize worker: claiming a task failed (${claimFailures} in a row) — retrying in ${waitMs} ms`,
            err,
          );
          await sleep(waitMs, signal);
          continue;
        }
        claimFailures = 0;
        if (!task) {
          const waited = performance.now() - claimStarted;
          if (waited < idlePollMs) {
            await sleep(idlePollMs - waited, signal);
          }
          continue;
        }
        const claimedAt = performance.now();
        metricsOf?.(toLeasedTask(task))?.timing(
          'resize.claim',
          claimedAt - waitStart,
          { queue },
          { taskId: task.taskId },
        );
        const coordination = coordinationOf?.(toLeasedTask(task));
        // A database starts the lease before its claim reply arrives. A broker may have spent
        // most of that time long polling, so the start of the call is only a lower bound. In
        // either case, confirm a short remaining lease before touching the task. A successful
        // renewal establishes a fresh bound from the start of the renewal, not its reply.
        let leaseDeadline = claimStarted + leaseMs;
        if (
          !signal.aborted &&
          leaseDeadline - performance.now() <= leaseMs / 2
        ) {
          const confirmed = await this.#confirmClaim(task, signal);
          if (confirmed === undefined) {
            await sleep(idlePollMs, signal);
            continue;
          }
          leaseDeadline = confirmed;
        }
        if (signal.aborted) {
          if (performance.now() < leaseDeadline) {
            await this.#giveBackAtShutdown(task, coordination);
          }
          break;
        }
        // Not a task this worker runs (see ConsumerDeps.accepts): back to the queue for another.
        if (accepts && !accepts(toLeasedTask(task))) {
          await this.#giveBack(
            task,
            coordination,
            `resize worker: task ${task.taskId} was given back: this worker does not accept it`,
          );
          waitStart = performance.now();
          await sleep(idlePollMs, signal);
          continue;
        }
        // Delivered more often than allowed (its workers kept crashing mid-task): dead, not
        // retried.
        if (task.attempts > maxAttempts) {
          await this.#finish(
            task,
            coordination,
            new ResizeError(
              `resize worker: task ${task.taskId} exceeded maxAttempts (${maxAttempts})`,
              { code: 'RESIZE_TASK_MAX_ATTEMPTS', retryable: false },
            ),
            {
              forceDead: true,
              claim: { queue, start: claimedAt, stop: signal },
            },
          );
          waitStart = performance.now();
          continue;
        }
        await this.#runTask(
          task,
          coordination,
          signal,
          { queue, start: claimedAt, stop: signal },
          leaseDeadline,
        );
        waitStart = performance.now();
      }
    } finally {
      signal.removeEventListener('abort', startCut);
      // Not cleared: a handler that outlives the loop is still detached at the deadline. The timer
      // no longer keeps the process alive.
      cutTimer?.unref();
    }
  }

  /** Confirm a slow claim before starting work. An uncertain or expired renewal is left alone. */
  async #confirmClaim(
    task: ClaimedTask,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    const { tasks, timing, logger } = this.#deps;
    const started = performance.now();
    const deadline = started + timing.leaseMs;
    try {
      const held = await queueIo(
        Math.min(timing.leaseMs, timing.operationTimeoutMs ?? 30_000),
        (ioSignal) => tasks.renew(task, timing.leaseMs, { signal: ioSignal }),
        AbortSignal.any([signal, this.#cut]),
      );
      if (held && performance.now() < deadline) {
        return deadline;
      }
      logNeverThrow(
        logger,
        `resize worker: task ${task.taskId} could not confirm its lease after a slow claim — left to its next delivery`,
        undefined,
        'warn',
      );
    } catch (err) {
      logNeverThrow(
        logger,
        `resize worker: confirming the lease of task ${task.taskId} after a slow claim failed — left to its next delivery`,
        err,
      );
    }
    return undefined;
  }

  /**
   * Run one claimed task under its lease, holding its gate lock (when it has one), then complete,
   * fail or give it back. `claim` (the consumed queue and its claim time) labels and times its
   * outcome.
   */
  async #runTask(
    task: ClaimedTask,
    coordination: TaskCoordination | undefined,
    signal: AbortSignal,
    claim: ClaimStart,
    initialLeaseDeadline: number,
  ): Promise<void> {
    const { tasks, timing, handle, logger, stopGraceMs } = this.#deps;
    const { leaseMs, taskTimeoutMs } = timing;
    const heartbeatMs = Math.max(1, Math.floor(leaseMs / 2));
    // The gate outlives the lease by one heartbeat interval: the lock and the lease are moved by
    // the same tick, so after a crash a redelivery that starts once the lease has ended still finds
    // its gate held.
    const runningGateMs = leaseMs + heartbeatMs;
    // Per-task lease-loss signal; worker shutdown also aborts the current task, so it finishes
    // its current variant, skips the rest, goes back to the queue, and the loop exits promptly.
    const taskController = new AbortController();
    const leaseController = new AbortController();
    const onShutdown = () => taskController.abort();
    signal.addEventListener('abort', onShutdown, { once: true });
    let leaseLost = false;
    const lost = Promise.withResolvers<void>();
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let leaseDeadline = initialLeaseDeadline;
    const loseLease = () => {
      if (run.terminal) {
        return;
      }
      leaseLost = true;
      run.leaseLost = true;
      taskController.abort();
      leaseController.abort();
      lost.resolve();
    };
    const armExpiry = () => {
      clearTimeout(expiryTimer);
      const left = leaseDeadline - performance.now();
      if (left <= 0) {
        loseLease();
      } else {
        expiryTimer = setTimeout(loseLease, left);
      }
    };
    // The gate lock gets runningGateMs when the task starts: the task may have waited in the queue
    // for most of the lock's time. Each heartbeat that renewed the lease extends it again, until the
    // task ends. Gate calls run one after another, so the one made after the task lands last. A
    // heartbeat skips its extend while an earlier one is still pending, which serves as well: a
    // slow lock store gets no backlog, and the task's end waits for at most that one call, and
    // never longer than the gate bound.
    const gate = this.#gate(task, coordination);
    let ended = false;
    // Set once the task's end stops waiting for the gate calls made while it ran: a call still
    // pending then must not take a lapsed lock back behind the end's own call.
    let settled = false;
    const running = () => !leaseLost && !settled;
    const run: GateRun = { lease: leaseController.signal };
    armExpiry();
    try {
      if (leaseLost) {
        signal.removeEventListener('abort', onShutdown);
        return;
      }
      const hold = () =>
        this.#holdGate(task, gate, runningGateMs, { retake: running, run });
      let extendPending = false;
      let gateCalls = hold();
      // The renewals not answered yet: one may still report the lease lost when the task ends.
      const renewals = new Set<Promise<void>>();
      let renewalPending = false;
      const renewLease = () => {
        if (performance.now() >= leaseDeadline) {
          loseLease();
          return;
        }
        if (renewalPending || leaseLost) {
          return;
        }
        renewalPending = true;
        const renewalStarted = performance.now();
        // Inside an interval a synchronous throw, or a `then` on a plain value, would be an uncaught
        // exception and end the process: a custom queue's `renew` may do either.
        let renewed: Promise<boolean>;
        try {
          renewed = queueIo(
            Math.max(
              1,
              Math.min(
                timing.operationTimeoutMs ?? 30_000,
                leaseDeadline - renewalStarted,
              ),
            ),
            (ioSignal) => tasks.renew(task, leaseMs, { signal: ioSignal }),
          );
        } catch (err) {
          renewed = Promise.reject(err);
        }
        const renewal = renewed
          .then(
            (held) => {
              if (!held || performance.now() >= leaseDeadline) {
                loseLease();
              } else if (!leaseLost && !ended) {
                leaseDeadline = Math.max(
                  leaseDeadline,
                  renewalStarted + leaseMs,
                );
                armExpiry();
              }
              if (held && !leaseLost && gate && !ended && !extendPending) {
                extendPending = true;
                gateCalls = gateCalls
                  // Not after the task ended, or once its lease is known to be lost.
                  .then(() => (ended || leaseLost ? undefined : hold()))
                  .finally(() => {
                    extendPending = false;
                  });
              }
            },
            (err) => {
              if (
                ResizeError.isResizeError(err) &&
                err.code === 'RESIZE_QUEUE_TIMEOUT'
              ) {
                // The I/O timeout can fire just before the lease timer. The driver may
                // still be renewing, so no terminal action can safely follow it.
                loseLease();
              }
              logNeverThrow(logger, 'resize worker: lease renewal failed', err);
            },
          )
          .finally(() => {
            renewalPending = false;
          });
        renewals.add(renewal);
        void renewal.then(() => renewals.delete(renewal));
      };
      // The first heartbeat uses the remaining lease. A slow claim must not delay it until
      // halfway through a new, locally assumed lease.
      let heartbeatInterval: ReturnType<typeof setInterval> | undefined;
      const heartbeat = setTimeout(
        () => {
          renewLease();
          heartbeatInterval = setInterval(renewLease, heartbeatMs);
        },
        Math.max(1, Math.floor((leaseDeadline - performance.now()) / 2)),
      );

      // Race the handler against taskTimeoutMs: one hung I/O call must not wedge the worker (the
      // heartbeat would keep renewing it forever). The handler's rejection is always handled, so a
      // detached handler that settles after a timeout never becomes an unhandled rejection.
      let handlerOk = false;
      let handlerRejection: unknown;
      let handlerRendered: unknown;
      let timedOut = false;
      // The stop had come when the timeout fired: the timeout only ended the wait for a stopped task.
      let stoppedFirst = false;
      // The stop deadline ended the wait: the handler is still running, and is detached.
      let cutOff = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          stoppedFirst = signal.aborted;
          resolve();
        }, taskTimeoutMs);
      });
      const cut =
        stopGraceMs === undefined
          ? undefined
          : untilDeadline(undefined, false, this.#cut);
      try {
        if (performance.now() >= leaseDeadline) {
          loseLease();
          return;
        }
        await Promise.race([
          handle(toLeasedTask(task), {
            signal: taskController.signal,
            stop: signal,
            detached: this.#cut,
          }).then(
            (result) => {
              handlerOk = true;
              handlerRendered = (result as { rendered?: unknown } | undefined)
                ?.rendered;
            },
            (err) => {
              handlerRejection = err;
            },
          ),
          timeout,
          lost.promise,
          ...(cut
            ? [
                cut.late.then(() => {
                  cutOff = true;
                }),
              ]
            : []),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
        cut?.cancel();
        clearTimeout(heartbeat);
        clearInterval(heartbeatInterval);
        signal.removeEventListener('abort', onShutdown);
      }
      // The outcome is read once, as the race ended: a handler that settles after a timeout must not
      // change the branch below.
      const ok = handlerOk;
      const handlerError = handlerRejection;
      const rendered = handlerRendered;
      ended = true;
      if (cutOff) {
        // Still running at the stop deadline. The worker makes no more calls for it (no renewal, no
        // terminal call, no gate call) and reports nothing: its claim waits out its lease, and this
        // delivery stays counted. `run.leaseLost`: no pending gate call takes the lock back or makes
        // a final action again.
        taskController.abort();
        settled = true;
        run.leaseLost = true;
        logNeverThrow(
          logger,
          `resize worker: task ${task.taskId} was still running at the stop deadline (stopGraceMs ${stopGraceMs} ms) — detached: it starts no new upload, media write or delete, and its claim is left to its lease (this delivery counts as an attempt)`,
          undefined,
          'warn',
        );
        return;
      }
      if (timedOut) {
        // Abort at once: the handler must not wait behind a pending gate call. A timed-out handler
        // runs on: its queue writes are token-fenced, and its media replace is refused over rows whose
        // signatures changed since its task started (MongoMediaStore), so it can still replace a newer
        // row that carries the same signatures.
        taskController.abort();
      }
      // From here on every wait of this task shares one deadline: the task's end, and with it the
      // loop and the shutdown, waits for the queue's renewals and the lock store for at most one gate
      // bound in all. A gate call made after the deadline is still sent, but its answer is not
      // waited for.
      const gateDeadline = gateDeadlineIn(this.#gateWaitMs);
      // A renewal still in flight may yet report the lease lost: wait for its answer first, on every
      // queue (a gating one too).
      if (
        renewals.size > 0 &&
        !(await this.#within(Promise.all(renewals).then(nothing), gateDeadline))
      ) {
        loseLease();
        logNeverThrow(
          logger,
          this.#cut.aborted
            ? `resize worker: the lease renewal of task ${task.taskId} had not answered at the stop deadline (stopGraceMs ${stopGraceMs} ms) — the task ends without its answer`
            : `resize worker: the lease renewal of task ${task.taskId} did not answer within ${this.#gateWaitMs} ms — the task ends without its answer${gate ? '; no time left after the lease renewal: its gate calls are sent without waiting for them' : ''}`,
          undefined,
          'warn',
        );
      }
      // True when a renewal reported the lease lost. Another worker may hold the task now. Any write
      // would be stale: SQS accepts the delete of an old receipt, and both deliveries share the gate
      // owner, so a completion here would release the gate of the delivery that runs it now. So no
      // terminal call, no gate call and no event: the task is left to its next delivery.
      const leftAfterLeaseLoss = (): boolean => {
        // CPU-bound work may have delayed the expiry timer beyond the lease.
        if (!leaseLost && performance.now() >= leaseDeadline) {
          loseLease();
        }
        if (!leaseLost) {
          return false;
        }
        taskController.abort();
        const failure =
          handlerError === undefined ? '' : `: ${causeText(handlerError)}`;
        logNeverThrow(
          logger,
          `resize worker: task ${task.taskId} lost its lease — left to its next delivery${failure}`,
          undefined,
          'warn',
        );
        return true;
      };
      if (leftAfterLeaseLoss()) {
        return;
      }
      // Best-effort deduplication must not spend the remaining lease before the durable queue
      // outcome. Late gate answers are repaired by #finalGate, so give settled calls one turn.
      await this.#within(gateCalls, gateDeadlineIn(0));
      // A renewal whose wait the gate bound or the stop deadline ended may have reported the lease
      // lost while the gate calls were waited for.
      if (leftAfterLeaseLoss()) {
        return;
      }
      settled = true;

      if (timedOut && !stoppedFirst) {
        await this.#finish(
          task,
          coordination,
          new ResizeError(
            `resize worker: task ${task.taskId} exceeded taskTimeoutMs (${taskTimeoutMs}ms)`,
            { code: 'RESIZE_TASK_TIMEOUT' },
          ),
          { gateDeadline, run, claim },
        );
      } else if (ok) {
        try {
          const completed = await this.#untilCut(
            `completing task ${task.taskId}`,
            (ioSignal) => tasks.complete(task, { signal: ioSignal }),
            leaseController.signal,
          );
          if (completed === TIMED_OUT) {
            return;
          }
          if (leftAfterLeaseLoss()) {
            return;
          }
          if (completed) {
            run.terminal = true;
            clearTimeout(expiryTimer);
            await this.#finalGate(
              run,
              (deadline, detached) =>
                this.#releaseGate(task, gate, deadline, detached),
              gateDeadline,
            );
            await this.#report('completed', task, undefined, claim, rendered);
          } else {
            logNeverThrow(
              logger,
              `resize worker: task ${task.taskId} finished, but this worker no longer holds it — its previews are stored; the next delivery finds them fresh`,
              undefined,
              'warn',
            );
          }
        } catch (err) {
          logNeverThrow(
            logger,
            `resize worker: completing task ${task.taskId} failed`,
            err,
          );
        }
      } else if (signal.aborted && !notRetryable(handlerError)) {
        // Stopped by the shutdown, not by its own failure: not an attempt. A stop that came before
        // the task's timeout is a give-back too: the timeout only ended the wait for a stopped task.
        // A non-retryable error still dead-letters: the task proved it can never succeed before the
        // shutdown stopped it.
        await this.#giveBackAtShutdown(task, coordination, {
          gateDeadline,
          run,
          handlerError,
        });
      } else {
        await this.#finish(task, coordination, handlerError, {
          gateDeadline,
          run,
          claim,
        });
      }
    } finally {
      clearTimeout(expiryTimer);
    }
  }

  /**
   * A task's outcome, once the queue took it: recorded on its Resizer's metrics sink, labelled
   * with the queue this loop consumes and timed from its claim, then sent to the observers. The
   * queue a payload names is the producer's (an SQS body), so a different one is context only.
   * `rendered` is what the handler resolved on a completed task; only that outcome passes it.
   */
  async #report(
    event: TaskEvent,
    task: ClaimedTask,
    error: unknown,
    claim: ClaimStart,
    rendered?: unknown,
  ): Promise<void> {
    this.#deps.metricsOf?.(toLeasedTask(task))?.timing(
      'resize.task',
      performance.now() - claim.start,
      {
        queue: claim.queue,
        pipeline: task.pipeline,
        outcome: OUTCOMES[event],
        ...errorCodeLabel(error),
      },
      {
        taskId: task.taskId,
        mediaId: task.mediaId,
        attempts: task.attempts,
        variants: task.previews.length,
        ...(typeof rendered === 'number' ? { rendered } : {}),
        ...(task.queue === claim.queue ? {} : { payloadQueue: task.queue }),
      },
    );
    const { events, logger, timing } = this.#deps;
    const waitStart = performance.now();
    const observers = Promise.try(() =>
      events?.(event, toLeasedTask(task), error),
    ).then(nothing, (err) => {
      // A throwing observer must not undo the task's state or stop the loop.
      logNeverThrow(
        logger,
        `resize worker: ${event} event handler failed`,
        err,
      );
    });
    const ended = await this.#waitForObservers(observers, claim.stop);
    if (ended !== 'settled') {
      const bound =
        ended === 'stop'
          ? `the worker is stopping, and waits ${this.#observerGraceMs} ms at most`
          : `taskTimeoutMs is ${timing.taskTimeoutMs} ms`;
      logNeverThrow(
        logger,
        `resize worker: the ${event} observers of task ${task.taskId} did not settle within ${Math.round(performance.now() - waitStart)} ms (${bound}) — the worker goes on, and they keep running`,
        undefined,
        'warn',
      );
    }
  }

  /**
   * Wait for a task's observers up to the bounds OBSERVER_STOP_GRACE_MS states; whatever is still
   * pending then goes on alone. Resolves with what ended the wait, so a line names the right bound.
   */
  async #waitForObservers(
    observers: Promise<void>,
    stop: AbortSignal,
  ): Promise<'settled' | 'timeout' | 'stop'> {
    const limit = untilDeadline(
      gateDeadlineIn(this.#deps.timing.taskTimeoutMs),
    );
    const graceOver = Promise.withResolvers<'stop'>();
    let grace: ReturnType<typeof untilDeadline> | undefined;
    const startGrace = () => {
      grace = untilDeadline(gateDeadlineIn(this.#observerGraceMs));
      void grace.late.then(() => graceOver.resolve('stop'));
    };
    if (stop.aborted) {
      startGrace();
    } else {
      stop.addEventListener('abort', startGrace, { once: true });
    }
    try {
      return await Promise.race([
        observers.then(() => 'settled' as const),
        limit.late.then(() => 'timeout' as const),
        graceOver.promise,
      ]);
    } finally {
      limit.cancel();
      grace?.cancel();
      stop.removeEventListener('abort', startGrace);
    }
  }

  /**
   * Retry the task after its backoff, or dead-letter it (forced, not retryable, last attempt) with
   * its Resizer's cooldown. Its gate lock is then held until the retry is due plus one lease, or
   * for the cooldown: the task's final gate action (see #finalGate), whose call waits until
   * `opts.gateDeadline` at most (default: one gate bound). `opts.claim` labels and times its
   * outcome (see #report). Once the queue took the failure it is logged, before the gate hold, so
   * the final gate hold cannot hold the line back.
   */
  async #finish(
    task: ClaimedTask,
    coordination: TaskCoordination | undefined,
    error: unknown,
    opts: {
      forceDead?: boolean;
      gateDeadline?: GateDeadline;
      run?: GateRun;
      claim: ClaimStart;
    },
  ): Promise<void> {
    const { tasks, timing, logger } = this.#deps;
    const dead =
      opts.forceDead ||
      notRetryable(error) ||
      task.attempts >= timing.maxAttempts;
    const text = causeText(error);
    const attempt = `attempt ${task.attempts} of ${timing.maxAttempts}, code ${codeText(error)}`;
    const noLongerHeld = () =>
      logNeverThrow(
        logger,
        `resize worker: task ${task.taskId} failed, but this worker no longer holds it — left to its next delivery: ${text}`,
        undefined,
        'warn',
      );
    const gate = this.#gate(task, coordination);
    const gateDeadline = opts.gateDeadline ?? gateDeadlineIn(this.#gateWaitMs);
    try {
      if (dead) {
        const cooldownMs =
          coordination?.cooldownMs ?? defaultCoordination.cooldownMs;
        let continued = false;
        const failed = await this.#untilCut(
          `failing task ${task.taskId}`,
          (ioSignal) =>
            tasks.fail(task, 'dead', text, {
              cooldownMs,
              signal: ioSignal,
              onContinued: () => {
                continued = true;
              },
            }),
          opts.run?.lease,
        );
        if (failed === TIMED_OUT) {
          return;
        }
        if (opts.run?.leaseLost) {
          return;
        }
        if (failed) {
          if (opts.run) {
            opts.run.terminal = true;
          }
          if (continued) {
            logNeverThrow(
              logger,
              `resize worker: task ${task.taskId} of media ${task.mediaId} failed (${attempt}) — additional demand is queued for another delivery: ${text}`,
              undefined,
              'warn',
            );
            await this.#holdUntil(
              task,
              gate,
              Date.now() + timing.leaseMs,
              always,
              gateDeadline,
              opts.run,
            );
            await this.#report('failed', task, error, opts.claim);
            return;
          }
          logNeverThrow(
            logger,
            `resize worker: task ${task.taskId} of media ${task.mediaId} is dead (${attempt}, ${deadReason(error, opts.forceDead)}) — new tasks for its media and pipeline wait ${cooldownMs} ms: ${text}`,
            // A module error's line says it all. The stack of an unexpected error is what an operator
            // needs: it follows as the logger prints it, and only the line above is the module's.
            isModuleError(error) ? undefined : error,
          );
          await this.#holdUntil(
            task,
            gate,
            Date.now() + cooldownMs,
            always,
            gateDeadline,
            opts.run,
          );
          await this.#report('deadLettered', task, error, opts.claim);
        } else {
          noLongerHeld();
        }
        return;
      }
      const retryInMs = backoffMs(task.attempts, timing);
      const retryAt = new Date(Date.now() + retryInMs);
      const failed = await this.#untilCut(
        `failing task ${task.taskId}`,
        (ioSignal) => tasks.fail(task, { retryAt }, text, { signal: ioSignal }),
        opts.run?.lease,
      );
      if (failed === TIMED_OUT) {
        return;
      }
      if (opts.run?.leaseLost) {
        return;
      }
      if (failed) {
        if (opts.run) {
          opts.run.terminal = true;
        }
        logNeverThrow(
          logger,
          `resize worker: task ${task.taskId} of media ${task.mediaId} failed (${attempt}) — retrying in ${retryInMs} ms: ${text}`,
          undefined,
          'warn',
        );
        await this.#holdUntil(
          task,
          gate,
          Math.max(Date.now(), retryAt.getTime()) + timing.leaseMs,
          always,
          gateDeadline,
          opts.run,
        );
        await this.#report('failed', task, error, opts.claim);
      } else {
        noLongerHeld();
      }
    } catch (err) {
      logNeverThrow(
        logger,
        `resize worker: failing task ${task.taskId} failed (it had failed with: ${text})`,
        err,
      );
    }
  }

  /** The gate lock `task` holds (see GateLock), or undefined when it holds none. */
  #gate(
    task: ClaimedTask,
    coordination: TaskCoordination | undefined,
  ): GateLock | undefined {
    const locks = coordination?.locks;
    if (
      this.#deps.tasks.gatesByTask ||
      task.gateOwner === undefined ||
      !locks
    ) {
      return undefined;
    }
    return {
      locks,
      key:
        task.gateKey ??
        gateKey(task.resizer, task.queue, task.mediaId, task.pipeline),
      owner: task.gateOwner,
      gateTtlMs: coordination.gateTtlMs,
    };
  }

  /**
   * Move the gate lock's expiry to `ttlMs` from now, when there is one, waiting until
   * `opts.deadline` at most (default: one gate bound). When the extend finds the lock lapsed, take
   * it back once under the task's owner, while `opts.retake()` still allows it (default: always);
   * `false` from that acquire (another request holds the gate) is ignored. `opts.run` and
   * `opts.detached`: see GateCallOptions. Never rejects.
   */
  async #holdGate(
    task: ClaimedTask,
    gate: GateLock | undefined,
    ttlMs: number,
    opts: {
      retake?: () => boolean;
      deadline?: GateDeadline;
    } & GateCallOptions = {},
  ): Promise<void> {
    if (!gate) {
      return;
    }
    const deadline = opts.deadline ?? gateDeadlineIn(this.#gateWaitMs);
    const how = { run: opts.run, detached: opts.detached };
    const held = await this.#gateCall(
      task,
      'extending',
      (signal) => gate.locks.extend(gate.key, gate.owner, ttlMs, { signal }),
      deadline,
      how,
    );
    if (held === false && (opts.retake ?? always)()) {
      await this.#gateCall(
        task,
        'taking back',
        (signal) => gate.locks.acquire(gate.key, gate.owner, ttlMs, { signal }),
        deadline,
        how,
      );
    }
  }

  /**
   * A final hold (see #finalGate): the gate lock held until `until`, so a hold made again later
   * keeps the same end, and one made after `until` is skipped.
   */
  #holdUntil(
    task: ClaimedTask,
    gate: GateLock | undefined,
    until: number,
    retake: () => boolean,
    gateDeadline: GateDeadline,
    run: GateRun | undefined,
    detached = false,
  ): Promise<void> {
    return this.#finalGate(
      run,
      (deadline, detached) => {
        const ttlMs = until - Date.now();
        return ttlMs > 0
          ? this.#holdGate(task, gate, ttlMs, { retake, deadline, detached })
          : Promise.resolve();
      },
      gateDeadline,
      detached,
    );
  }

  /**
   * The task's final gate action, `act`, waiting until `deadline` at most. With the task's running
   * phase behind it (`run`), every running call that answers after this point is followed by
   * `act` again, with one more gate bound: that call's write may have landed after this one (see
   * GateLock). Never rejects.
   */
  #finalGate(
    run: GateRun | undefined,
    act: (deadline: GateDeadline, detached?: boolean) => Promise<void>,
    deadline: GateDeadline,
    detached = false,
  ): Promise<void> {
    const first = act(deadline, detached);
    if (run) {
      run.final = first;
      run.again = () => act(gateDeadlineIn(this.#gateWaitMs), true);
    }
    return first;
  }

  /**
   * Release the gate lock, when there is one, waiting until `deadline` at most (`detached`: see
   * GateCallOptions). Never rejects.
   */
  async #releaseGate(
    task: ClaimedTask,
    gate: GateLock | undefined,
    deadline: GateDeadline,
    detached?: boolean,
  ): Promise<void> {
    if (!gate) {
      return;
    }
    await this.#gateCall(
      task,
      'releasing',
      (signal) => gate.locks.release(gate.key, gate.owner, { signal }),
      deadline,
      { detached },
    );
  }

  /**
   * One lock store call for the gate lock of `task`, made at once. The Consumer waits for its
   * answer until `deadline` (only for an answer already there, once that has passed); a call still
   * pending then goes on without it. Resolves with the answer, or undefined when the call rejected
   * or did not answer in time (both logged, as failed calls). Never rejects.
   */
  async #gateCall(
    task: ClaimedTask,
    action: 'extending' | 'releasing' | 'taking back',
    call: (signal: AbortSignal) => Promise<boolean>,
    deadline: GateDeadline,
    { run, detached }: GateCallOptions = {},
  ): Promise<boolean | undefined> {
    const { logger } = this.#deps;
    const what = `${action} the gate lock of task ${task.taskId}`;
    // A rejection is logged whenever it comes, so a call the worker stopped waiting for never
    // becomes an unhandled rejection.
    const failed = (err: unknown) => {
      logNeverThrow(logger, `resize worker: ${what} failed`, err);
      return undefined;
    };
    let answer: Promise<boolean | undefined>;
    try {
      const io = new AbortController();
      const abort = () => io.abort();
      const timer = setTimeout(abort, Math.max(1, msLeft(deadline)));
      timer.unref();
      if (this.#cut.aborted) {
        abort();
      } else {
        this.#cut.addEventListener('abort', abort, { once: true });
      }
      // Observe the real answer even after cancellation: a driver that ignored it may have
      // applied a late extend, which still needs the final gate action repeated below.
      answer = Promise.try(() => call(io.signal))
        .then((held) => held, failed)
        .finally(() => {
          clearTimeout(timer);
          this.#cut.removeEventListener('abort', abort);
        });
    } catch (err) {
      return failed(err);
    }
    if (run) {
      // A running call that answers after the final gate action has started: make that action
      // again, after it (see GateLock).
      void answer.then(() => {
        const { final, again, leaseLost } = run;
        if (final && again && !leaseLost) {
          void final.then(again);
        }
      });
    }
    // The wait this call gets: what is left of its deadline (none once a task's end has used up
    // its one gate bound).
    const waitMs = Math.max(0, Math.round(msLeft(deadline)));
    const { late, cancel } = untilDeadline(deadline, detached, this.#cut);
    try {
      const result = await Promise.race([answer, late]);
      if (result === TIMED_OUT) {
        if (this.#cut.aborted) {
          // A warn, as the other stop deadline lines: a call sent once the deadline has passed gets
          // one timer turn, which a healthy networked lock store cannot answer in.
          logNeverThrow(
            logger,
            `resize worker: ${what} had not answered at the stop deadline (stopGraceMs ${this.#deps.stopGraceMs} ms) — the call goes on without the worker`,
            undefined,
            'warn',
          );
        } else {
          logNeverThrow(
            logger,
            waitMs === 0
              ? `resize worker: ${what} was sent with no time left to wait for it: the task's gate bound (${this.#gateWaitMs} ms) was used up before it, by a lease renewal or earlier gate calls that did not answer — the call goes on without the worker`
              : `resize worker: ${what} timed out: gave up waiting after ${waitMs} ms (the gate bound is ${this.#gateWaitMs} ms per call, and for all the calls at a task's end) — the call goes on without the worker`,
          );
        }
        return undefined;
      }
      return result;
    } finally {
      cancel();
    }
  }

  /**
   * Wait for `calls` until `deadline`, or the stop deadline, at most; whatever is still pending
   * then goes on alone. Resolves true when they settled in time.
   */
  async #within(
    calls: Promise<void>,
    deadline: GateDeadline,
  ): Promise<boolean> {
    const { late, cancel } = untilDeadline(deadline, false, this.#cut);
    try {
      return (await Promise.race([calls, late])) !== TIMED_OUT;
    } finally {
      cancel();
    }
  }

  /**
   * One queue call (`what` names it in the line), made at once, and the wait for its answer: until
   * the stop deadline at most (see ConsumerDeps.stopGraceMs), and without one for as long as it
   * takes. Resolves with the answer, or with TIMED_OUT (logged) when the deadline came first: the
   * call is then left to its lease. A rejection before the deadline rejects.
   */
  async #untilCut<T>(
    what: string,
    call: (signal: AbortSignal) => T | PromiseLike<T>,
    lease?: AbortSignal,
  ): Promise<T | typeof TIMED_OUT> {
    const { stopGraceMs, logger } = this.#deps;
    const answer = queueIo(
      this.#deps.timing.operationTimeoutMs ?? 30_000,
      call,
      lease ? AbortSignal.any([this.#cut, lease]) : this.#cut,
    );
    if (stopGraceMs === undefined) {
      return answer;
    }
    const { late, cancel } = untilDeadline(undefined, false, this.#cut);
    try {
      const result = await Promise.race([answer, late]);
      if (result === TIMED_OUT) {
        // Its rejection, whenever it comes, is nobody's to handle.
        answer.catch(nothing);
        logNeverThrow(
          logger,
          `resize worker: ${what} had not answered at the stop deadline (stopGraceMs ${stopGraceMs} ms) — left to its lease`,
          undefined,
          'warn',
        );
      }
      return result;
    } finally {
      cancel();
    }
  }

  // The worker's shutdown stopped the task before or while it ran. `opts.handlerError`: what its
  // handler rejected with, for the log line. It is usually the shutdown itself (the remaining
  // variants were skipped), not a failure, and the task is given back all the same.
  async #giveBackAtShutdown(
    task: ClaimedTask,
    coordination: TaskCoordination | undefined,
    opts: {
      gateDeadline?: GateDeadline;
      run?: GateRun;
      handlerError?: unknown;
    } = {},
  ): Promise<void> {
    const failure =
      opts.handlerError === undefined
        ? ''
        : ` (stopped with: ${causeText(opts.handlerError)})`;
    await this.#giveBack(
      task,
      coordination,
      `resize worker: task ${task.taskId} was stopped by a worker shutdown`,
      `resize worker: shutdown — task ${task.taskId} is back in the queue${failure}`,
      opts,
    );
  }

  // The task was not processed, so it goes back with no event, no backoff and, where the queue
  // can release it, without counting the delivery. A queue without `release` retries it at once
  // through `fail`, which records `reason`; the delivery then counts, but it is never dead-lettered
  // here. Its gate lock (when it has one) is held for gateTtlMs, as a freshly queued task holds
  // it, so a long deploy does not reopen the gate. `done`, when given, is logged at info once the
  // task is back.
  async #giveBack(
    task: ClaimedTask,
    coordination: TaskCoordination | undefined,
    reason: string,
    done?: string,
    opts: { gateDeadline?: GateDeadline; run?: GateRun } = {},
  ): Promise<void> {
    const { tasks, logger } = this.#deps;
    // The hold comes first, while the task is not back yet. It only extends the lock, never takes
    // a lapsed one back: a worker that lost its lease without knowing it (its renewals hung) gives
    // the task back after the next holder may have completed it and released the gate.
    const gate = this.#gate(task, coordination);
    if (gate) {
      const holding = this.#holdUntil(
        task,
        gate,
        Date.now() + gate.gateTtlMs,
        never,
        opts.gateDeadline ?? gateDeadlineIn(this.#gateWaitMs),
        opts.run,
        true,
      );
      await this.#within(holding, gateDeadlineIn(0));
    }
    if (opts.run?.leaseLost) {
      return;
    }
    try {
      const held = await this.#untilCut(
        `giving task ${task.taskId} back`,
        (ioSignal) =>
          tasks.release
            ? tasks.release(task, { signal: ioSignal })
            : tasks.fail(task, { retryAt: new Date() }, reason, {
                signal: ioSignal,
              }),
        opts.run?.lease,
      );
      if (held === true && opts.run) {
        opts.run.terminal = true;
      }
      if (held !== TIMED_OUT && held && done) {
        logNeverThrow(logger, done, undefined, 'info');
      }
    } catch (err) {
      logNeverThrow(
        logger,
        `resize worker: giving task ${task.taskId} back failed`,
        err,
      );
    }
  }
}
