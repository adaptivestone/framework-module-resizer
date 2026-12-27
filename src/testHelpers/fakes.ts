// Test-only fakes for the driver contracts: atomic media commands; locks that honour owners
// (memoryLocks never expire, clockLocks expire on a clock the test controls); and in-memory task
// queues that share one row store (oldest-first claims, fenced leases, retry times and dead tasks).
// MemoryTaskQueue behaves like the database queue: it gates by task (one active task per Resizer,
// media, pipeline and queue, and a dead task holds the gate until its cooldown ends), filters
// claims by Resizer, gives tasks back with `release` and answers findActive. PlainTaskQueue has
// the SQS shape and stores every task; ReleasingTaskQueue adds `release` to it. observedQueue
// wraps one so a test can stop an idle worker once its work is handled. fakeQueueDriver is a queue
// driver factory over PlainTaskQueue; fakeDatabaseParts are database parts whose task queue is a
// MemoryTaskQueue; memoryStorage keeps files in a map; memoryStorageDriver and
// fakeDatabaseDriver are the storage and database drivers a test registers by name;
// silentLogger drops every message; recordingMetrics keeps every metrics call; refKey reads the
// key of a fake storage ref; asS3Client types a recording fake as the S3 SDK client.
import type { S3Client } from '@aws-sdk/client-s3';
import type {
  DatabaseDriver,
  DatabaseParts,
  QueueDriver,
  StorageDriver,
} from '../contracts/drivers.ts';
import type { LockStore } from '../contracts/locks.ts';
import type {
  LoadedMedia,
  MediaCommit,
  MediaInvalidation,
  MediaStore,
} from '../contracts/media.ts';
import type {
  MetricContext,
  MetricLabels,
  ResizeMetrics,
} from '../contracts/metrics.ts';
import type { ResizeStorage } from '../contracts/storage.ts';
import {
  type ClaimedTask,
  type ClaimOptions,
  type FailOptions,
  type NewTask,
  type TaskAddResult,
  TaskQueue,
} from '../contracts/taskQueue.ts';
import { ResizeSetupError } from '../errors.ts';
import { storedDims } from '../freshness.ts';
import { generationKeys } from '../helpers/mediaRevision.ts';
import { randomHex } from '../helpers/random.ts';
import { canonicalizeVariants } from '../images.ts';
import type {
  EnqueueReceipt,
  MediaLike,
  Preview,
  QueueTimingOptions,
  ResizeLogger,
  StorageRef,
} from '../types.d.ts';

/**
 * The `key` of a storage ref built by a fake storage, as text. Refs are opaque (`unknown`) to the
 * core; a ref without a `key` gives 'undefined', as the untyped `ref.key` in a template did.
 */
export function refKey(ref: StorageRef): string {
  return String((ref as { key?: unknown } | null | undefined)?.key);
}

/**
 * A recording fake typed as the SDK client. S3Storage only ever calls `send`, so the fake has no
 * other member; the type import is erased, so this file loads no SDK.
 */
export function asS3Client(fake: {
  send(command: never): Promise<unknown>;
}): S3Client {
  return fake as unknown as S3Client;
}

/** A logger that drops every message. */
export const silentLogger: ResizeLogger = {
  info() {},
  warn() {},
  error() {},
};

/** One call a recordingMetrics() sink received; labels and context default to {}. */
export interface MetricCall {
  kind: 'count' | 'timing';
  name: string;
  value: number;
  labels: MetricLabels;
  context: MetricContext;
}

/** A metrics sink that keeps every call in `calls` and counts its flush() calls in `flushes`. */
export function recordingMetrics(): ResizeMetrics & {
  calls: MetricCall[];
  flushes: number;
} {
  const calls: MetricCall[] = [];
  const sink = {
    calls,
    flushes: 0,
    count: (
      name: string,
      value: number,
      labels: MetricLabels = {},
      context: MetricContext = {},
    ) => {
      calls.push({ kind: 'count', name, value, labels, context });
    },
    timing: (
      name: string,
      value: number,
      labels: MetricLabels = {},
      context: MetricContext = {},
    ) => {
      calls.push({ kind: 'timing', name, value, labels, context });
    },
    flush: () => {
      sink.flushes += 1;
    },
  };
  return sink;
}

/** In-memory locks (no expiry). Owners are honoured: only the holder extends or releases a lock. */
export function memoryLocks(): LockStore {
  const held = new Map<string, string>(); // key → owner
  return {
    acquire: async (key, owner) => {
      if (held.has(key)) {
        return false;
      }
      held.set(key, owner);
      return true;
    },
    extend: async (key, owner) => held.get(key) === owner,
    release: async (key, owner) => {
      if (held.get(key) !== owner) {
        return false;
      }
      held.delete(key);
      return true;
    },
  };
}

/** A LockStore whose locks a test can inspect. */
export interface ClockLocks extends LockStore {
  /** The lock on `key`, expired or not; `undefined` when there is none. */
  entry(key: string): { owner: string; expiresAt: number } | undefined;
}

/**
 * In-memory locks that expire on `now` (default Date.now), as the lock contract says: a lock is
 * live until `expiresAt`, and then another owner can take it over. An expired lock is never
 * extended, but its owner can still release it until someone takes it over.
 */
export function clockLocks(now: () => number = () => Date.now()): ClockLocks {
  const held = new Map<string, { owner: string; expiresAt: number }>();
  const live = (key: string) => {
    const lock = held.get(key);
    return lock && lock.expiresAt > now() ? lock : undefined;
  };
  return {
    acquire: async (key, owner, ttlMs) => {
      if (live(key)) {
        return false;
      }
      held.set(key, { owner, expiresAt: now() + ttlMs });
      return true;
    },
    extend: async (key, owner, ttlMs) => {
      const lock = live(key);
      if (lock?.owner !== owner) {
        return false;
      }
      lock.expiresAt = now() + ttlMs;
      return true;
    },
    release: async (key, owner) => {
      if (held.get(key)?.owner !== owner) {
        return false;
      }
      held.delete(key);
      return true;
    },
    entry: (key) => {
      const lock = held.get(key);
      return lock ? { ...lock } : undefined;
    },
  };
}

export interface FakeMediaOptions {
  docs?: Map<string, MediaLike>;
  load?: MediaStore['loadMedia'];
  commit?: MediaStore['commit'];
  invalidatePreviews?: MediaStore['invalidatePreviews'];
  pendingCleanup?: MediaStore['pendingCleanup'];
  acknowledgeCleanup?: MediaStore['acknowledgeCleanup'];
  verify?: MediaStore['verify'];
}

/** Own function properties remain present in the type when a test spreads this object. */
export interface FakeMediaStore {
  loadMedia: MediaStore['loadMedia'];
  commit: MediaStore['commit'];
  invalidatePreviews: MediaStore['invalidatePreviews'];
  pendingCleanup: NonNullable<MediaStore['pendingCleanup']>;
  acknowledgeCleanup: NonNullable<MediaStore['acknowledgeCleanup']>;
  verify?: MediaStore['verify'];
}

/** In-memory media commands with the same source/generation fences as Mongo. */
export function fakeMedia(parts: FakeMediaOptions = {}): FakeMediaStore {
  const docs = parts.docs ?? new Map<string, MediaLike>();
  const schedule = (
    doc: MediaLike,
    rows: Preview[],
    resizer: string,
    notBefore?: Date,
  ) => {
    if (!notBefore) {
      return;
    }
    doc.resizeCleanup = [
      ...(doc.resizeCleanup ?? []),
      ...rows
        .filter((row) => row.storageRef != null)
        .map((row) => ({
          id: randomHex(),
          resizer,
          pipeline: row.pipeline ?? 'default',
          ref: row.storageRef,
          notBefore,
        })),
    ];
  };
  return {
    loadMedia:
      parts.load ??
      (async (id) => {
        const doc = docs.get(id);
        if (!doc) {
          return null;
        }
        if (!Array.isArray(doc.previews)) {
          throw new ResizeSetupError(`fakeMedia: ${id} has no previews array`);
        }
        return doc as LoadedMedia;
      }),
    commit:
      parts.commit ??
      (async (args) => {
        const doc = docs.get(args.mediaId);
        if (!doc) {
          return { status: 'gone', stored: [], removed: [] };
        }
        const { expected } = args;
        if (!expected.sourceRevision) {
          throw new ResizeSetupError('commit requires sourceRevision', {
            code: 'RESIZE_MEDIA_REVISION_MISSING',
          });
        }
        const keys = generationKeys(expected.scope);
        const identities = new Set<string>();
        const rows = args.rows.filter((row) => {
          if (typeof row.identity !== 'string' || row.identity.length === 0) {
            throw new ResizeSetupError('preview identity is required', {
              code: 'RESIZE_MEDIA_ROW_NOT_KEPT',
            });
          }
          if (identities.has(row.identity)) {
            return false;
          }
          identities.add(row.identity);
          return true;
        });
        const changed = (doc.previews ?? []).some(
          (row) =>
            row != null &&
            typeof row.identity === 'string' &&
            identities.has(row.identity) &&
            !expected.previews.some(
              (seen) =>
                seen.identity === row.identity &&
                (seen.origin ?? null) === (row.origin ?? null) &&
                (seen.encodeSig ?? null) === (row.encodeSig ?? null),
            ),
        );
        if (
          doc.original?.sourceRevision !== expected.sourceRevision ||
          (doc.resizeGenerations?.[keys.resizer] ?? 0) !==
            expected.resizerGeneration ||
          (doc.resizeGenerations?.[keys.pipeline] ?? 0) !==
            expected.pipelineGeneration ||
          changed
        ) {
          return { status: 'superseded', stored: [], removed: [] };
        }
        const removed = (doc.previews ?? []).filter(
          (row) =>
            row != null &&
            typeof row.identity === 'string' &&
            identities.has(row.identity),
        );
        doc.previews = [
          ...(doc.previews ?? []).filter((row) => !removed.includes(row)),
          ...rows.map((row) => ({ ...row })),
        ];
        if (args.backfillDims && doc.original && !storedDims(doc.original)) {
          Object.assign(doc.original, args.backfillDims);
        }
        schedule(doc, removed, expected.scope.resizer, args.cleanup?.notBefore);
        return { status: 'committed', stored: rows, removed };
      }),
    invalidatePreviews:
      parts.invalidatePreviews ??
      (async (args) => {
        const doc = docs.get(args.mediaId);
        if (!doc) {
          return { status: 'gone', removed: [], generations: {} };
        }
        const keys = generationKeys({
          resizer: args.resizer,
          pipeline: args.pipeline ?? 'default',
        });
        const key = args.pipeline === undefined ? keys.resizer : keys.pipeline;
        const removed = (doc.previews ?? []).filter(
          (row) =>
            row != null &&
            (row.resizer ?? 'default') === args.resizer &&
            (args.pipeline === undefined ||
              (row.pipeline ?? 'default') === args.pipeline),
        );
        doc.previews = (doc.previews ?? []).filter(
          (row) => !removed.includes(row),
        );
        doc.resizeGenerations = {
          ...doc.resizeGenerations,
          [key]: (doc.resizeGenerations?.[key] ?? 0) + 1,
        };
        if (args.revoke && args.cleanup) {
          for (const entry of doc.resizeCleanup ?? []) {
            if (
              entry.resizer === args.resizer &&
              (args.pipeline === undefined ||
                (entry.pipeline ?? 'default') === args.pipeline)
            ) {
              entry.notBefore = args.cleanup.notBefore;
            }
          }
        }
        schedule(doc, removed, args.resizer, args.cleanup?.notBefore);
        return {
          status: 'committed',
          removed,
          generations: { ...doc.resizeGenerations },
        };
      }),
    pendingCleanup:
      parts.pendingCleanup ??
      (async (id, resizer, now, limit) =>
        (docs.get(id)?.resizeCleanup ?? [])
          .filter(
            (entry) =>
              entry.resizer === resizer && +new Date(entry.notBefore) <= +now,
          )
          .slice(0, limit)),
    acknowledgeCleanup:
      parts.acknowledgeCleanup ??
      (async (id, ids) => {
        const doc = docs.get(id);
        if (doc) {
          doc.resizeCleanup = (doc.resizeCleanup ?? []).filter(
            (entry) => !ids.includes(entry.id),
          );
        }
      }),
    ...(parts.verify ? { verify: parts.verify } : {}),
  };
}

interface Row {
  id: string;
  task: NewTask;
  status: 'pending' | 'processing' | 'completed' | 'dead';
  attempts: number;
  token: string | null;
  leaseUntil: number;
  availableAt: number;
  /** True from `add` until `complete`, or until a later `add` takes over the dead row. */
  active: boolean;
  /** MemoryTaskQueue only: a dead row holds the gate until this time. */
  cooldownUntil?: number;
  error?: string;
  demandVersion?: number;
}

export interface RowQueueOptions {
  /** The timing of every queue name. */
  timing?: Partial<QueueTimingOptions>;
  /** Per queue name; when it gives none, `timing` applies. */
  queueTiming?: Record<string, Partial<QueueTimingOptions>>;
  /** The queue names served; default: every name. */
  queues?: readonly string[];
}

/**
 * The rows and the lease logic of the in-memory task queues: oldest-first claims, fenced leases,
 * retry times and dead tasks. A claimed task carries the `gateOwner` it was added with, when it has
 * one. `rows`, `added`, `claims` and `leases` are open for assertions.
 */
abstract class RowQueue extends TaskQueue {
  readonly rows: Row[] = [];
  /** Every `add` call, also those that stored nothing. */
  readonly added: NewTask[] = [];
  /** Every `claim` call, with the lease it asked for, also those that claimed nothing. */
  readonly claims: Array<{ queue: string; leaseMs: number }> = [];
  /** Every task a `claim` call handed out (`claims` also records the empty ones). */
  readonly leases: ClaimedTask[] = [];
  readonly #timing: Partial<QueueTimingOptions>;
  readonly #queueTiming: Record<string, Partial<QueueTimingOptions>>;
  readonly #queues: readonly string[] | undefined;
  #seq = 0;

  constructor(opts: RowQueueOptions = {}) {
    super();
    this.#timing = opts.timing ?? {};
    this.#queueTiming = opts.queueTiming ?? {};
    this.#queues = opts.queues;
  }

  servesQueue(queue: string): boolean {
    return this.#queues?.includes(queue) ?? true;
  }

  getTiming(queue: string): Partial<QueueTimingOptions> {
    return Object.hasOwn(this.#queueTiming, queue)
      ? this.#queueTiming[queue]
      : this.#timing;
  }

  async add(task: NewTask): Promise<TaskAddResult> {
    this.added.push(task);
    this.#seq += 1;
    const row: Row = {
      id: `task-${this.#seq}`,
      task,
      status: 'pending',
      attempts: 0,
      token: null,
      leaseUntil: 0,
      availableAt: 0,
      active: true,
      demandVersion: 0,
    };
    this.rows.push(row);
    return { status: 'added', taskId: row.id };
  }

  /** Claims any Resizer's task: `opts.resizers` is ignored. */
  async claim(
    queue: string,
    leaseMs: number,
    _signal?: AbortSignal,
    _opts?: ClaimOptions,
  ): Promise<ClaimedTask | null> {
    return this.claimFirst(queue, leaseMs, () => true);
  }

  /** Lease the oldest due row of `queue` that `takes` accepts; every `claim` comes here. */
  protected claimFirst(
    queue: string,
    leaseMs: number,
    takes: (row: Row) => boolean,
  ): ClaimedTask | null {
    this.claims.push({ queue, leaseMs });
    const now = Date.now();
    const row = this.rows.find(
      (r) =>
        r.task.queue === queue &&
        takes(r) &&
        ((r.status === 'pending' && r.availableAt <= now) ||
          (r.status === 'processing' && r.leaseUntil < now)),
    );
    if (!row) {
      return null;
    }
    this.#seq += 1;
    row.status = 'processing';
    row.attempts += 1;
    row.token = `lease-${this.#seq}`;
    row.leaseUntil = now + leaseMs;
    const leased: ClaimedTask = {
      taskId: row.id,
      resizer: row.task.resizer,
      queue: row.task.queue,
      mediaId: row.task.mediaId,
      pipeline: row.task.pipeline,
      previews: row.task.previews,
      token: row.token,
      attempts: row.attempts,
      demandVersion: row.demandVersion ?? 0,
      ...(row.task.gateOwner === undefined
        ? {}
        : { gateOwner: row.task.gateOwner }),
      ...(row.task.gateKey === undefined ? {} : { gateKey: row.task.gateKey }),
    };
    this.leases.push(leased);
    return leased;
  }

  /** The row `task` still holds under its lease token. */
  protected held(task: ClaimedTask): Row | undefined {
    return this.rows.find(
      (r) =>
        r.id === task.taskId &&
        r.status === 'processing' &&
        r.token === task.token,
    );
  }

  /**
   * The body of `release` for the queues that have it: a held task is due again at once, behind
   * the tasks already due (like the database queue, which claims the task that became due first),
   * and the delivery is not counted. `active` is unchanged. `false` when the task is not held.
   */
  protected giveBack(task: ClaimedTask): boolean {
    const row = this.held(task);
    if (!row) {
      return false;
    }
    this.rows.splice(this.rows.indexOf(row), 1);
    row.status = 'pending';
    row.token = null;
    row.availableAt = 0;
    row.attempts -= 1;
    this.rows.push(row);
    return true;
  }

  async renew(task: ClaimedTask, leaseMs: number): Promise<boolean> {
    const row = this.held(task);
    if (!row) {
      return false;
    }
    row.leaseUntil = Math.max(row.leaseUntil, Date.now() + leaseMs);
    return true;
  }

  async complete(task: ClaimedTask): Promise<boolean> {
    const row = this.held(task);
    if (!row) {
      return false;
    }
    row.status = 'completed';
    row.active = false;
    return true;
  }

  /** Without a gate there is no cooldown to keep: `opts.cooldownMs` is ignored. */
  async fail(
    task: ClaimedTask,
    next: { retryAt: Date } | 'dead',
    error: string,
    _opts?: FailOptions,
  ): Promise<boolean> {
    const row = this.held(task);
    if (!row) {
      return false;
    }
    row.error = error;
    if (next === 'dead') {
      row.status = 'dead';
    } else {
      row.status = 'pending';
      row.token = null;
      row.availableAt = next.retryAt.getTime();
    }
    return true;
  }
}

export interface MemoryTaskQueueOptions extends RowQueueOptions {
  /** The cooldown clock (default Date.now). Leases and retry times stay on Date.now. */
  now?: () => number;
}

/**
 * The in-memory database queue. It keeps one active task per Resizer, media, pipeline and queue:
 * `add` reports any other active task as `in-flight`, through its retries and a `release`, until
 * `complete`. A dead task holds the gate for the `cooldownMs` given to `fail`; after that the next
 * `add` takes it over. `claim` honours `resizers`.
 */
export class MemoryTaskQueue extends RowQueue {
  readonly gatesByTask = true;
  readonly claimFilters = true;
  readonly #now: () => number;

  constructor(opts: MemoryTaskQueueOptions = {}) {
    super(opts);
    this.#now = opts.now ?? (() => Date.now());
  }

  /** The active row of this Resizer, media, pipeline and queue: the gate. */
  #gate(key: {
    resizer: string;
    mediaId: string;
    pipeline: string;
    queue: string;
  }): Row | undefined {
    return this.rows.find(
      (row) =>
        row.active &&
        row.task.resizer === key.resizer &&
        row.task.mediaId === key.mediaId &&
        row.task.pipeline === key.pipeline &&
        row.task.queue === key.queue,
    );
  }

  async add(task: NewTask): Promise<TaskAddResult> {
    const gate = this.#gate(task);
    if (gate) {
      const cooledDown =
        gate.status === 'dead' &&
        (gate.cooldownUntil === undefined || gate.cooldownUntil <= this.#now());
      if (!cooledDown) {
        this.added.push(task);
        if (gate.status === 'pending' || gate.status === 'processing') {
          const merged = canonicalizeVariants([
            ...gate.task.previews,
            ...task.previews,
          ]);
          if (merged.length > canonicalizeVariants(gate.task.previews).length) {
            gate.task = { ...gate.task, previews: merged };
            gate.demandVersion = (gate.demandVersion ?? 0) + 1;
            return { status: 'added', taskId: gate.id };
          }
        }
        return { status: 'in-flight', taskId: gate.id };
      }
      // The dead task's cooldown is over: it stops being the gate, and this task takes its place.
      gate.active = false;
    }
    return super.add(task);
  }

  async claim(
    queue: string,
    leaseMs: number,
    _signal?: AbortSignal,
    opts?: ClaimOptions,
  ): Promise<ClaimedTask | null> {
    const served = opts?.resizers;
    return this.claimFirst(
      queue,
      leaseMs,
      (row) => served === undefined || served.includes(row.task.resizer),
    );
  }

  async fail(
    task: ClaimedTask,
    next: { retryAt: Date } | 'dead',
    error: string,
    opts?: FailOptions,
  ): Promise<boolean> {
    const row = this.held(task);
    if (
      row &&
      next === 'dead' &&
      (row.demandVersion ?? 0) !== (task.demandVersion ?? 0)
    ) {
      this.#continueDemand(row);
      opts?.onContinued?.();
      return true;
    }
    if (!row || !(await super.fail(task, next, error))) {
      return false;
    }
    if (next === 'dead') {
      row.cooldownUntil = this.#now() + (opts?.cooldownMs ?? 0);
    }
    return true;
  }

  #continueDemand(row: Row): void {
    row.status = 'pending';
    row.token = null;
    row.attempts = 0;
    row.availableAt = 0;
  }

  async complete(task: ClaimedTask): Promise<boolean> {
    const row = this.held(task);
    if (row && (row.demandVersion ?? 0) !== (task.demandVersion ?? 0)) {
      this.#continueDemand(row);
      return true;
    }
    return super.complete(task);
  }

  /** Give a held task back; it keeps the gate. */
  async release(task: ClaimedTask): Promise<boolean> {
    return this.giveBack(task);
  }

  /** The gate, while it is pending or processing; a dead task is never reported. */
  async findActive(query: {
    resizer: string;
    mediaId: string;
    pipeline: string;
    queue: string;
  }): Promise<EnqueueReceipt[]> {
    const gate = this.#gate(query);
    if (!gate || (gate.status !== 'pending' && gate.status !== 'processing')) {
      return [];
    }
    return [{ taskId: gate.id, previews: gate.task.previews }];
  }
}

/**
 * The SQS shape: no gate, no claim filter and no findActive. Every `add` stores a row, and any
 * worker may claim any Resizer's task.
 */
export class PlainTaskQueue extends RowQueue {}

/**
 * PlainTaskQueue with `release`, which gives a held task back as MemoryTaskQueue's does: due again
 * at once, behind the tasks already due, and the delivery is not counted. `releaseCalls` lists the
 * task ids passed to `release`.
 */
export class ReleasingTaskQueue extends PlainTaskQueue {
  readonly releaseCalls: string[] = [];

  async release(task: ClaimedTask): Promise<boolean> {
    this.releaseCalls.push(task.taskId);
    return this.giveBack(task);
  }
}

/**
 * An in-memory task queue (MemoryTaskQueue unless `Queue` says otherwise) that records the queue
 * name of every claim in `claimedQueues` and calls `onIdle` with them whenever a claim finds
 * nothing, so a test can stop an idle worker deterministically once its work is handled. The
 * default stops a framework worker the way the host does, with SIGTERM. Pass PlainTaskQueue when a
 * task of a Resizer the worker does not serve must fail rather than be given back. The claim
 * passes no filter on, so a test sees every Resizer's tasks.
 */
export function observedQueue(
  onIdle: (claimedQueues: readonly string[]) => void = () =>
    process.emit('SIGTERM'),
  Queue: typeof MemoryTaskQueue | typeof PlainTaskQueue = MemoryTaskQueue,
): { tasks: MemoryTaskQueue | PlainTaskQueue; claimedQueues: string[] } {
  const tasks = new Queue({ timing: { idlePollMs: 1 } });
  const claimedQueues: string[] = [];
  const claim = tasks.claim.bind(tasks);
  tasks.claim = async (queue: string, leaseMs: number) => {
    claimedQueues.push(queue);
    const next = await claim(queue, leaseMs);
    if (!next) {
      onIdle(claimedQueues);
    }
    return next;
  };
  return { tasks, claimedQueues };
}

/**
 * An `onIdle` for observedQueue that stops a framework worker with SIGTERM once every one of
 * `names` has been claimed, and only once: a worker on several queues has one claim loop per
 * queue, and each of them may find nothing.
 */
export function sigtermOnceClaimed(
  names: readonly string[],
): (claimedQueues: readonly string[]) => void {
  let sent = false;
  return (claimedQueues) => {
    if (!sent && names.every((name) => claimedQueues.includes(name))) {
      sent = true;
      process.emit('SIGTERM');
    }
  };
}

/**
 * A queue driver with the given `validate` (none by default): its `fromConfig` builds a
 * PlainTaskQueue serving exactly the names of the entries it is given, each with its entry's
 * timing, and keeps each queue it built in `built`.
 */
export function fakeQueueDriver(
  validate?: QueueDriver['validate'],
): QueueDriver & { built: PlainTaskQueue[] } {
  const built: PlainTaskQueue[] = [];
  return {
    ...(validate ? { validate } : {}),
    built,
    fromConfig: (entries) => {
      const tasks = new PlainTaskQueue({
        queues: entries.map((entry) => entry.name),
        queueTiming: Object.fromEntries(
          entries.map((entry) => [entry.name, entry.timing]),
        ),
      });
      built.push(tasks);
      return tasks;
    },
  };
}

/** What DatabaseParts.taskQueue is given. */
export type DatabaseTaskQueueOptions = Parameters<
  NonNullable<DatabaseParts['taskQueue']>
>[0];

/** Database parts as fakeDatabaseParts() builds them, with its records. */
export type FakeDatabaseParts = DatabaseParts & {
  taskQueueCalls: DatabaseTaskQueueOptions[];
  built: MemoryTaskQueue[];
};

/**
 * Database parts over `media` (default fakeMedia()) and memoryLocks. `taskQueue` builds a
 * MemoryTaskQueue serving exactly the names it is given, each with the timing `getTiming` gives
 * it, and records each call's options in `taskQueueCalls`, with the queue it built in `built`.
 */
export function fakeDatabaseParts(
  media: MediaStore = fakeMedia(),
): FakeDatabaseParts {
  const taskQueueCalls: DatabaseTaskQueueOptions[] = [];
  const built: MemoryTaskQueue[] = [];
  return {
    media,
    locks: memoryLocks(),
    taskQueueCalls,
    built,
    taskQueue(opts) {
      taskQueueCalls.push(opts);
      const tasks = new MemoryTaskQueue({
        queues: opts.queues,
        queueTiming: Object.fromEntries(
          opts.queues.map((queue) => [queue, opts.getTiming(queue) ?? {}]),
        ),
      });
      built.push(tasks);
      return tasks;
    },
  };
}

/**
 * Storage in memory: files by key, refs are `{ key }`, public URLs are `/m/<key>`. `files` is open
 * for assertions. With `withDelete`, `storage.delete` removes the key's file (a missing key is
 * success) and pushes the key to `deleted`; without it, the storage has no `delete`.
 */
export function memoryStorage(opts: { withDelete?: boolean } = {}): {
  storage: ResizeStorage;
  files: Map<string, Buffer>;
  deleted: string[];
} {
  const files = new Map<string, Buffer>();
  const deleted: string[] = [];
  const keyOf = (ref: StorageRef) => (ref as { key: string }).key;
  const storage: ResizeStorage = {
    download: async (ref) => {
      const body = files.get(keyOf(ref));
      if (body === undefined) {
        throw new Error(`no file ${keyOf(ref)}`);
      }
      return body;
    },
    upload: async ({ key, body }) => {
      files.set(key, Buffer.from(body));
      return { key };
    },
    publicUrl: (ref) => `/m/${keyOf(ref)}`,
  };
  if (opts.withDelete) {
    storage.delete = async (ref) => {
      files.delete(keyOf(ref));
      deleted.push(keyOf(ref));
    };
  }
  return { storage, files, deleted };
}

/** A storage driver whose `fromConfig` builds a new memoryStorage(), kept in `built`. */
export function memoryStorageDriver(): StorageDriver & {
  built: ResizeStorage[];
} {
  const built: ResizeStorage[] = [];
  return {
    built,
    fromConfig: () => {
      const { storage } = memoryStorage();
      built.push(storage);
      return storage;
    },
  };
}

export interface DocMediaCalls {
  commitCalls: MediaCommit[];
  invalidateCalls: MediaInvalidation[];
}

/** One implementation for recording fixtures and ordinary fake media stores. */
export function docMedia(
  docs: Map<string, MediaLike>,
): FakeMediaStore & DocMediaCalls {
  const store = fakeMedia({ docs });
  const commitCalls: MediaCommit[] = [];
  const invalidateCalls: MediaInvalidation[] = [];
  const commit = store.commit.bind(store);
  const invalidate = store.invalidatePreviews.bind(store);
  return Object.assign(store, {
    commitCalls,
    invalidateCalls,
    commit: async (args: MediaCommit) => {
      commitCalls.push(args);
      return commit(args);
    },
    invalidatePreviews: async (args: MediaInvalidation) => {
      invalidateCalls.push(args);
      return invalidate(args);
    },
  });
}

/**
 * A database driver whose `fromConfig` builds fakeDatabaseParts() over docMedia(docs); each parts
 * object it built is kept in `built`.
 */
export function fakeDatabaseDriver(): DatabaseDriver & {
  docs: Map<string, MediaLike>;
  built: FakeDatabaseParts[];
} {
  const docs = new Map<string, MediaLike>();
  const built: FakeDatabaseParts[] = [];
  return {
    docs,
    built,
    fromConfig: () => {
      const parts = fakeDatabaseParts(docMedia(docs));
      built.push(parts);
      return parts;
    },
  };
}
