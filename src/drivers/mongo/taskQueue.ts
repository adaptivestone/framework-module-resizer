// MongoTaskQueue: the task queue as documents of a ResizeTask model (see createResizeModels).
//
// The task row is the gate: at most one row per Resizer, media, pipeline and queue is `active`,
// and a unique partial index enforces it. So add() reads the active row first, and reports it in
// flight when that row already covers the demand, otherwise it unions the additional payload. An
// indexed read costs far less than an insert that ends in a duplicate key. With no active row it inserts,
// and the unique index settles any race. A row stays active from add() until complete(), through
// its retries and give-backs. A dead row stays active through its cooldown; the next add() then
// retires it (`active: false`, its error kept for inspection) and inserts a new row.
//
// Completing a claim conditionally retires its demand revision, or requeues a newer revision. The lease token fences every write after a
// claim, so a worker that lost its lease can never complete, fail or release a task another worker
// now holds.
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import {
  type ClaimedTask,
  type ClaimOptions,
  type FailOptions,
  type NewTask,
  type QueueOperationOptions,
  type TaskAddResult,
  TaskQueue,
} from '../../contracts/taskQueue.ts';
import { ResizeError, ResizeSetupError } from '../../errors.ts';
import {
  codeText,
  isModuleError,
  logNeverThrow,
  messageText,
} from '../../helpers/log.ts';
import { randomHex } from '../../helpers/random.ts';
import { canonicalizeVariants } from '../../helpers/variants.ts';
import type {
  EnqueueReceipt,
  MissingPreview,
  QueueTimingOptions,
  ResizeLogger,
} from '../../types.d.ts';
import { modelGetter } from './modelOption.ts';
import {
  gateIndexKeys,
  gateIndexOptions,
  resizeTaskFields,
} from './schemas.ts';

// biome-ignore lint/suspicious/noExplicitAny: a host-registered mongoose model
type TaskModel = any;

export interface MongoTaskQueueOptions {
  // The ResizeTask model, or a getter called on each use (for a model registered later).
  model?: TaskModel;
  getModel?: () => TaskModel;
  // Queue timing (lease, retries, polling, task timeout) of every queue name; missing values use
  // defaultQueueOptions.
  timing?: Partial<QueueTimingOptions>;
  // One queue name's timing, read on that name's first use (the framework adapter reads it from
  // its config file); when it gives none, `timing` applies.
  getTiming?: (queue: string) => Partial<QueueTimingOptions> | undefined;
  // The queue names this queue serves (servesQueue); default: every name. Claims are unchanged: a
  // worker claims the tasks of the queue name it was started for.
  queues?: readonly string[];
  logger?: ResizeLogger; // default: console
}

// The schema paths the gate and the lease need. Mongoose strict mode silently drops a path its
// schema lacks: a model ejected before tasks carried a Resizer and queue would file every task
// under Resizer 'default' on queue 'default'; one without availableAt would lose every retry time;
// one without active would turn the gate off (every add would store a task); one without
// cooldownUntil would end every dead task's cooldown at once. The queue also writes startedAt and
// finishedAt, which are not listed: nothing reads them, so a model without them only loses the
// times, while a missing listed path makes every add unconfirmed.
const WRITTEN_PATHS = [
  'fileId',
  'resizer',
  'queue',
  'pipeline',
  'previews',
  'status',
  'attempts',
  'availableAt',
  'active',
  'cooldownUntil',
  'leasedBy',
  'leaseToken',
  'leaseExpiresAt',
  'completedAt',
  'deadAt',
  'error',
  'demandVersion',
] as const;

// The schema check of each model: its RESIZE_MONGO_MODEL_OUTDATED error, or null when the schema
// has every written path (or the model exposes none). A model is checked once.
const schemaErrors = new WeakMap<object, ResizeSetupError | null>();
// The schema errors add() has logged: one line per model, not one per read.
const loggedSchemaErrors = new WeakSet<object>();
// Models whose gate index has been checked, or is being checked. Module-level, like
// loggedSchemaErrors: two queues on one model check once.
const gateChecked = new WeakSet<object>();

/** The model's RESIZE_MONGO_MODEL_OUTDATED error, or undefined when its schema is complete. */
function schemaError(model: TaskModel): ResizeSetupError | undefined {
  const cached = schemaErrors.get(model);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const schema = model.schema;
  const missing: string[] =
    typeof schema?.path === 'function'
      ? WRITTEN_PATHS.filter((path) => !schema.path(path))
      : [];
  // Strict subdocuments silently discard undeclared profile fields from the task.
  const row =
    typeof schema?.path === 'function'
      ? schema.path('previews')?.schema
      : undefined;
  if (typeof row?.path === 'function' && row.options?.strict !== false) {
    for (const key of Object.keys(resizeTaskFields('File').previews[0])) {
      if (key !== '_id' && !row.path(key)) {
        missing.push(`previews.${key}`);
      }
    }
  }
  const error =
    missing.length > 0
      ? new ResizeSetupError(
          `resize: the ResizeTask model has no ${missing.join(', ')} field(s), so Mongoose would drop them from every task — delete src/models/ResizeTask.ts and re-run npx --no -- resize-scaffold; for a hand-written model, port the fields from resizeTaskFields()`,
          { code: 'RESIZE_MONGO_MODEL_OUTDATED' },
        )
      : null;
  if (typeof model === 'object' || typeof model === 'function') {
    schemaErrors.set(model, error);
  }
  return error ?? undefined;
}

// Who holds a lease: the host name tells pods apart (every container's main process is pid 1).
const LEASE_HOLDER = `${hostname().slice(0, 64)}:${process.pid}`;

// A gate can change hands once between a read and an insert. Merge conflicts on the same gate
// have a separate budget bounded by the number of requested variants.
const ADD_ROUNDS = 2;

// The fields of a ResizeTask document this queue reads.
interface TaskDoc {
  _id: { toString(): string };
  fileId: { toString(): string };
  resizer?: string;
  queue?: string;
  pipeline: string;
  previews: MissingPreview[];
  attempts: number;
  leaseToken: string | null;
  demandVersion?: number;
}

// The fields of the active row that add() reads before it inserts.
interface GateDoc {
  _id: { toString(): string };
  status: string;
  cooldownUntil?: Date | null;
  previews?: MissingPreview[];
  demandVersion?: number;
}

export class MongoTaskQueue extends TaskQueue {
  readonly gatesByTask = true;
  readonly claimFilters = true;
  readonly #getModel: () => TaskModel;
  readonly #timing: Partial<QueueTimingOptions> | undefined;
  readonly #getTiming:
    | ((queue: string) => Partial<QueueTimingOptions> | undefined)
    | undefined;
  readonly #queues: readonly string[] | undefined;
  readonly #logger: ResizeLogger;

  constructor(opts: MongoTaskQueueOptions) {
    super();
    // A model that does not resolve is reported by verify() at boot and logged at runtime.
    this.#getModel = modelGetter<TaskModel>(opts, 'MongoTaskQueue');
    this.#timing = opts.timing;
    this.#getTiming = opts.getTiming;
    this.#queues = opts.queues;
    this.#logger = opts.logger ?? console;
  }

  /** The names in `queues`; every name without that option. */
  servesQueue(queue: string): boolean {
    return this.#queues?.includes(queue) ?? true;
  }

  /** The `getTiming` option's timing for `queue`, else `timing`. */
  getTiming(queue: string): Partial<QueueTimingOptions> {
    return this.#getTiming?.(queue) ?? this.#timing ?? {};
  }

  /**
   * Startup check: the ResizeTask model must be registered, its schema (when the model exposes
   * one) must have every field this queue writes, and its collection (when the model exposes one)
   * must have the gate index. The check reads the indexes; it never creates one.
   */
  async verify(): Promise<void> {
    const model = this.#getModel();
    if (!model) {
      throw new ResizeSetupError(
        'resize: the ResizeTask model is not registered — scaffold src/models/ResizeTask.ts (or pass `model`)',
        { code: 'RESIZE_MONGO_MODEL_MISSING' },
      );
    }
    const outdated = schemaError(model);
    if (outdated) {
      throw outdated;
    }
    await checkGateIndex(model);
    // A model that exposes no collection was not checked, and the first add skips it too.
    if (typeof model.collection?.indexes === 'function') {
      gateChecked.add(model);
    }
  }

  /** Never awaited by add(): a read must not wait for this, and it must not fail a read. */
  #checkGateOnce(model: TaskModel): void {
    try {
      if (
        gateChecked.has(model) ||
        typeof model.collection?.indexes !== 'function'
      ) {
        return;
      }
      gateChecked.add(model);
      // Nothing awaits this promise, so its handler must not throw: the guarded reads of log.ts.
      void checkGateIndex(model, { background: true }).catch((err: unknown) => {
        if (
          isModuleError(err) &&
          codeText(err) === 'RESIZE_MONGO_INDEX_MISSING'
        ) {
          // The line says it all, code included, as the worker's dead line does. Passed after it,
          // the error would be printed again by a logger that appends an error's message and stack
          // (the framework's prints the sentence three times). A failed Mongoose index build is not
          // the module's: it follows, as the logger prints an error.
          logNeverThrow(
            this.#logger,
            messageText(err),
            (err as { cause?: unknown }).cause,
          );
          return;
        }
        gateChecked.delete(model); // unknown: the next add asks again
      });
    } catch {
      // A model that cannot say what it exposes. The task is stored, so the add stands.
    }
  }

  // A missing model leaves a dispatch unconfirmed and is logged here (verify()
  // reports it at boot). A model whose schema lacks a field this queue writes throws
  // RESIZE_MONGO_MODEL_OUTDATED on first use, whether or not verify() ran: a strict schema would
  // drop the field silently (without `active` every add would store a task). add() logs it once
  // per model and resolves unconfirmed every time; every other method rejects with it.
  #model(): TaskModel | null {
    const model = this.#getModel();
    if (!model) {
      logNeverThrow(
        this.#logger,
        'resize mongo queue: the ResizeTask model is not registered — scaffold src/models/ResizeTask.ts',
      );
      return null;
    }
    const outdated = schemaError(model);
    if (outdated) {
      throw outdated;
    }
    return model;
  }

  async add(
    task: NewTask,
    opts?: QueueOperationOptions,
  ): Promise<TaskAddResult> {
    const gate = {
      resizer: task.resizer,
      fileId: task.mediaId,
      pipeline: task.pipeline,
      queue: task.queue,
    };
    try {
      const model = this.#model();
      if (!model) {
        return {
          status: 'unconfirmed',
          retryable: false,
          causeCode: 'RESIZE_MONGO_MODEL_MISSING',
        };
      }
      const requested = canonicalizeVariants(task.previews);
      let attempts = 0;
      const maxAttempts = ADD_ROUNDS + requested.length;
      let insertAttempts = 0;
      while (attempts < maxAttempts && insertAttempts < ADD_ROUNDS) {
        attempts++;
        opts?.signal?.throwIfAborted();
        // The primary: a lagging secondary could report a finished task as in flight, and nothing
        // would be queued.
        const active = (await model.findOne(
          { ...gate, active: true },
          {
            _id: 1,
            status: 1,
            cooldownUntil: 1,
            previews: 1,
            demandVersion: 1,
          },
          {
            readPreference: 'primary',
            ...(opts?.signal ? { signal: opts.signal } : {}),
          },
        )) as GateDoc | null;
        if (active) {
          const now = new Date();
          if (!canTakeOver(active, now)) {
            if (active.status === 'pending' || active.status === 'processing') {
              const previews = canonicalizeVariants(active.previews ?? []);
              const held = new Set(previews.map((v) => JSON.stringify(v)));
              const additional = requested.filter(
                (v) => !held.has(JSON.stringify(v)),
              );
              if (additional.length > 0) {
                const merged = await model.findOneAndUpdate(
                  {
                    _id: active._id,
                    active: true,
                    status: { $in: ['pending', 'processing'] },
                    // Check each complete variant atomically. Old rows may have subdocument
                    // _ids, and another add may have retained only part of this request since
                    // our read. Re-read instead of adding that overlap or bumping the version.
                    $and: additional.map((variant) => ({
                      previews: { $not: { $elemMatch: variant } },
                    })),
                  },
                  {
                    $addToSet: { previews: { $each: additional } },
                    $inc: { demandVersion: 1 },
                  },
                  {
                    returnDocument: 'after',
                    writeConcern: { w: 'majority' },
                    ...(opts?.signal ? { signal: opts.signal } : {}),
                  },
                );
                // Another merge or completion won the race. Retry against the current row.
                // On the same gate each conflict accounts for at least one requested variant.
                if (!merged) {
                  continue;
                }
                return { status: 'added', taskId: String(active._id) };
              }
              const confirmed = await confirmRunnable(model, active, opts);
              // The task ended since the read: the next round takes over its gate.
              if (!confirmed) {
                continue;
              }
              // The complete runnable payload. Dispatch uses the same conflict checks as
              // findActive, without asking for this row a second time.
              return {
                status: 'in-flight',
                taskId: String(active._id),
                previews: canonicalizeVariants(confirmed.previews ?? []),
              };
            }
            return { status: 'in-flight', taskId: String(active._id) };
          }
          // `active: true` in the filter lets only one of several adds that read this row retire it;
          // the unique index still picks one of their inserts.
          await model.findOneAndUpdate(
            { _id: active._id, active: true, ...takeOverRule(now) },
            { $set: { active: false } },
            opts?.signal ? { signal: opts.signal } : {},
          );
        }
        insertAttempts++;
        const taskId = await insertActive(
          model,
          { ...task, previews: requested },
          opts,
        );
        if (taskId !== null) {
          this.#checkGateOnce(model);
          return { status: 'added', taskId };
        }
        // Another add won the gate between the read and the insert: the next round reads it.
      }
      // Repeated races exhausted the budget. Do not claim coverage that was never confirmed.
      return { status: 'unconfirmed' };
    } catch (err) {
      if (
        ResizeError.isResizeError(err) &&
        err.code === 'RESIZE_MONGO_MODEL_OUTDATED'
      ) {
        if (!loggedSchemaErrors.has(err)) {
          loggedSchemaErrors.add(err);
          logNeverThrow(
            this.#logger,
            'resize mongo queue: the ResizeTask model is outdated (logged once) — every add is unconfirmed until the model is fixed',
            err,
          );
        }
        return {
          status: 'unconfirmed',
          retryable: false,
          causeCode: 'RESIZE_MONGO_MODEL_OUTDATED',
        };
      }
      logNeverThrow(
        this.#logger,
        `resize mongo queue: adding a task failed for media ${task.mediaId}`,
        err,
      );
      return { status: 'unconfirmed' };
    }
  }

  // One findOneAndUpdate that returns at once (the core polls every idlePollMs), so it ignores the
  // abort signal. The earliest due task wins: a waiting task whose availableAt has passed, or a
  // leased one whose lease ended. A lease keeps availableAt at its end, so tasks in backoff and
  // live leases lie outside the { queue, status, availableAt } index bounds and a claim reads
  // about one document, with no in-memory sort. Rows written before availableAt existed have none:
  // they are due once their leaseExpiresAt (a retry time or a lease end) has passed.
  async claim(
    queue: string,
    leaseMs: number,
    signal?: AbortSignal,
    opts?: ClaimOptions,
  ): Promise<ClaimedTask | null> {
    const model = this.#model();
    if (!model) {
      return null;
    }
    const now = new Date();
    const leaseEnd = new Date(now.getTime() + leaseMs);
    const served = opts?.resizers;
    const doc = (await model.findOneAndUpdate(
      {
        queue: named(queue),
        // Only the tasks of the Resizers this worker serves, when it says which.
        ...(served ? { resizer: { $in: namedAll(served) } } : {}),
        status: { $in: ['pending', 'processing'] },
        availableAt: { $not: { $gt: now } }, // due, or no availableAt yet
        // Rows written by a worker that keeps times in leaseExpiresAt (before availableAt existed,
        // or an older worker in a rolling deploy) still wait for it: a waiting row's retry time,
        // a leased row's lease. New waiting rows have leaseExpiresAt null.
        $or: [
          { status: 'pending', leaseExpiresAt: { $not: { $gt: now } } },
          { leaseExpiresAt: { $lt: now } },
        ],
      },
      {
        $set: {
          status: 'processing',
          leasedBy: LEASE_HOLDER,
          leaseToken: randomHex(),
          leaseExpiresAt: leaseEnd,
          availableAt: leaseEnd,
          startedAt: now, // this delivery's start
        },
        $inc: { attempts: 1 },
      },
      {
        sort: { availableAt: 1 },
        returnDocument: 'after',
        ...(signal ? { signal } : {}),
      },
    )) as TaskDoc | null;
    return doc ? toClaimedTask(doc) : null;
  }

  async renew(
    task: ClaimedTask,
    leaseMs: number,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    const leaseEnd = new Date(Date.now() + leaseMs);
    return this.#fenced(
      task,
      {
        $max: { leaseExpiresAt: leaseEnd, availableAt: leaseEnd },
      },
      opts,
    );
  }

  // Done: the task stops being the gate, so the next add() stores a new task.
  async complete(
    task: ClaimedTask,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    const completedAt = new Date();
    const completed = await this.#fenced(
      task,
      {
        $set: {
          status: 'completed',
          completedAt,
          finishedAt: completedAt,
          active: false,
        },
      },
      opts,
      this.#claimedDemand(task),
    );
    return completed || this.#continueDemand(task, opts);
  }

  // A retry keeps the gate. A dead task keeps it for `opts.cooldownMs` (none by default): until
  // then add() reports it in flight, and after that the next add() takes it over. Only a dead
  // task is finished; a retry leaves startedAt and finishedAt as they are.
  async fail(
    task: ClaimedTask,
    next: { retryAt: Date } | 'dead',
    error: string,
    opts?: FailOptions,
  ): Promise<boolean> {
    if (next === 'dead') {
      const deadAt = new Date();
      const failed = await this.#fenced(
        task,
        {
          $set: {
            status: 'dead',
            deadAt,
            finishedAt: deadAt,
            error,
            cooldownUntil: new Date(deadAt.getTime() + (opts?.cooldownMs ?? 0)),
          },
        },
        opts,
        this.#claimedDemand(task),
      );
      if (failed) {
        return true;
      }
      const continued = await this.#continueDemand(task, opts);
      if (continued) {
        opts?.onContinued?.();
      }
      return continued;
    }
    return this.#fenced(
      task,
      {
        $set: {
          status: 'pending',
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: next.retryAt,
          error,
        },
      },
      opts,
    );
  }

  // Due at once, and the claim's attempt taken back. The task keeps the gate and its times.
  async release(
    task: ClaimedTask,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    return this.#fenced(
      task,
      {
        $set: {
          status: 'pending',
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: new Date(),
        },
        $inc: { attempts: -1 },
      },
      opts,
    );
  }

  // The gate while it is pending or processing. A dead task still holding the gate is not
  // reported: nothing will run it.
  async findActive(
    query: {
      resizer: string;
      mediaId: string;
      pipeline: string;
      queue: string;
    },
    opts?: QueueOperationOptions,
  ): Promise<EnqueueReceipt[]> {
    const model = this.#model();
    if (!model) {
      return [];
    }
    const active = (await model.findOne(
      {
        resizer: query.resizer,
        fileId: query.mediaId,
        pipeline: query.pipeline,
        queue: query.queue,
        ...RUNNABLE,
      },
      { _id: 1, previews: 1, demandVersion: 1 },
      {
        readPreference: 'primary',
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    )) as GateDoc | null;
    const doc = active && (await confirmRunnable(model, active, opts));
    return doc
      ? [{ taskId: String(doc._id), previews: doc.previews ?? [] }]
      : [];
  }

  // The lease token and status are the fence: an expired-but-unclaimed lease may still finish
  // its work, while a re-claim mints a new token, so the old holder 0-matches.
  #claimedDemand(task: ClaimedTask): object {
    return (task.demandVersion ?? 0) === 0
      ? { demandVersion: { $in: [0, null] } }
      : { demandVersion: task.demandVersion };
  }

  async #continueDemand(
    task: ClaimedTask,
    opts?: QueueOperationOptions,
  ): Promise<boolean> {
    if (!this.#getModel()) {
      return false;
    }
    return this.#fenced(
      task,
      {
        $set: {
          status: 'pending',
          active: true,
          attempts: 0,
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: new Date(),
        },
      },
      opts,
    );
  }

  async #fenced(
    task: ClaimedTask,
    update: object,
    opts?: QueueOperationOptions,
    extra: object = {},
  ): Promise<boolean> {
    opts?.signal?.throwIfAborted();
    const model = this.#model();
    if (!model) {
      return false;
    }
    const doc = await model.findOneAndUpdate(
      {
        _id: task.taskId,
        leaseToken: task.token,
        status: 'processing',
        ...extra,
      },
      update,
      {
        returnDocument: 'after',
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
    return doc !== null;
  }
}

// Insert the task as the active row of its gate. Resolves with its id, or null when another
// active row holds the gate; any other write error rejects, a duplicate key on another index too.
async function insertActive(
  model: TaskModel,
  task: NewTask,
  opts?: QueueOperationOptions,
): Promise<string | null> {
  try {
    const [doc] = await model.create(
      [
        {
          fileId: task.mediaId,
          resizer: task.resizer,
          queue: task.queue,
          pipeline: task.pipeline,
          previews: task.previews,
          status: 'pending',
          attempts: 0,
          availableAt: new Date(),
          active: true,
          demandVersion: 0,
        },
      ],
      {
        writeConcern: { w: 'majority' },
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
    return String(doc._id);
  } catch (err) {
    if (isGateConflict(err)) {
      return null;
    }
    throw err;
  }
}

/** The filter of a task that a worker will run. */
const RUNNABLE = {
  active: true,
  status: { $in: ['pending', 'processing'] },
};

/**
 * `row`, a runnable task just read from the primary, once its demand can no longer roll back on a
 * failover; null when it has ended meanwhile. A majority read shows that at no cost for a row that
 * is not brand new. It trails the primary, so on its own it would show a finished task as active.
 * Otherwise a write that changes nothing waits until the row's earlier writes are on a majority.
 */
async function confirmRunnable(
  model: TaskModel,
  row: GateDoc,
  opts?: QueueOperationOptions,
): Promise<GateDoc | null> {
  const signal = opts?.signal ? { signal: opts.signal } : {};
  try {
    const held = await model.findOne(
      { _id: row._id, demandVersion: row.demandVersion, ...RUNNABLE },
      { _id: 1 },
      {
        readPreference: 'primary',
        readConcern: { level: 'majority' },
        ...signal,
      },
    );
    if (held) {
      return row;
    }
  } catch {
    // A server can refuse majority reads (enableMajorityReadConcern: false). The write decides, and
    // reports an abort or a lost connection.
  }
  return await model.findOneAndUpdate(
    { _id: row._id, ...RUNNABLE },
    { $set: { active: true } },
    {
      returnDocument: 'after',
      timestamps: false,
      writeConcern: { w: 'majority' },
      ...signal,
    },
  );
}

// A gate row that add() may take over: a completed row (a worker from before the gate leaves it
// active), or a dead row whose cooldown has passed (such a worker sets none). takeOverRule is the
// rule as a filter for the retiring update; canTakeOver applies it to the row add() has read.
function takeOverRule(now: Date) {
  return {
    $or: [
      { status: 'completed' },
      { status: 'dead', cooldownUntil: { $not: { $gt: now } } },
    ],
  };
}

function canTakeOver(row: GateDoc, now: Date): boolean {
  if (row.status === 'completed') {
    return true;
  }
  return (
    row.status === 'dead' &&
    !(row.cooldownUntil && row.cooldownUntil.getTime() > now.getTime())
  );
}

function toClaimedTask(doc: TaskDoc): ClaimedTask {
  return {
    taskId: doc._id.toString(),
    resizer: doc.resizer ?? 'default',
    queue: doc.queue ?? 'default',
    mediaId: doc.fileId.toString(),
    pipeline: doc.pipeline,
    previews: doc.previews ?? [],
    token: doc.leaseToken as string,
    attempts: doc.attempts,
    demandVersion: doc.demandVersion ?? 0,
  };
}

// Rows written before tasks carried a resizer/queue have neither field; they belong to 'default'.
function named(value: string) {
  return value === 'default' ? { $in: ['default', null] } : value;
}

// The same for a list of names: `$in` with null also matches a missing field.
function namedAll(values: readonly string[]): (string | null)[] {
  return values.includes('default') ? [...values, null] : [...values];
}

const GATE_KEYS = Object.keys(gateIndexKeys).sort();

// True when `keys` (an index key or a duplicate key's keyPattern) names exactly the gate keys.
function isGateKey(keys: object): boolean {
  const names = Object.keys(keys).sort();
  return (
    names.length === GATE_KEYS.length &&
    names.every((name, i) => name === GATE_KEYS[i])
  );
}

// The gate index as a message names it: its keys, unique, partial on active rows.
const GATE_INDEX_SPEC = `{ ${Object.entries(gateIndexKeys)
  .map(([key, order]) => `${key}: ${order}`)
  .join(
    ', ',
  )} } with { unique: true, partialFilterExpression: { active: true } }`;

// An index as the server lists it (the fields this check reads).
interface IndexInfo {
  name?: string;
  key?: object;
  unique?: boolean;
  partialFilterExpression?: unknown;
}

// MongoDB's NamespaceNotFound: listing the indexes of a collection that does not exist.
const NAMESPACE_NOT_FOUND = 26;

// The partial filters that select the active rows: the one the package declares, and the same
// filter spelt with `$eq` (the server keeps a filter as it was written).
const ACTIVE_ROWS = [
  gateIndexOptions.partialFilterExpression,
  { active: { $eq: true } },
];

// Mongoose's connection states (Connection#readyState) the check tells apart.
const CONNECTED = 1;
const CONNECTING = 2;

// The part of a Mongoose connection the index check reads.
interface ConnectionLike {
  readyState?: unknown;
  asPromise?: () => Promise<unknown>;
}

/**
 * Reject unless the model's collection has the gate index: without it concurrent adds can each
 * store a task (no index), or every add after a completed task is in flight with no id (a unique
 * index without the partial filter). A model that exposes no collection is not checked. It lists
 * the indexes on the primary, as the gate read does.
 *
 * With `background` (the check of the first added task), a NamespaceNotFound answer rejects with
 * the raw error: the task was just stored, so the collection exists, and that answer is unknown,
 * not missing. The missing-index error then also says what the gap costs, since it is logged.
 *
 * The connection must be open, or opening (the check waits for it); a closed one rejects at once
 * with RESIZE_MONGO_NOT_CONNECTED. The check then waits for the model's own `init()`: with
 * Mongoose's `autoIndex` on (an API server), Mongoose is still building the declared indexes when
 * the app boots, and listing them before that build ends would report the gate index missing on a
 * fresh database. `init()` runs once per model, so this builds nothing that Mongoose would not
 * build anyway, and with `autoIndex` off it builds nothing at all.
 */
async function checkGateIndex(
  model: TaskModel,
  opts: { background?: boolean } = {},
): Promise<void> {
  const collection = model.collection;
  if (typeof collection?.indexes !== 'function') {
    return;
  }
  const name = String(collection.collectionName ?? model.modelName ?? '');
  const missing = (why: string, cause?: unknown, cost = '') =>
    new ResizeSetupError(
      `resize: the ResizeTask collection '${name}' ${why}: the gate needs the index ${GATE_INDEX_SPEC} — create it through your migration process; the module never creates indexes${cost}`,
      { code: 'RESIZE_MONGO_INDEX_MISSING', cause },
    );
  await waitForConnection(model.db as ConnectionLike | undefined, name);
  // Mongoose's own index build (autoIndex); a failed build (e.g. duplicate active rows) is the
  // cause of a missing index, not an error of this check.
  let buildError: unknown;
  if (typeof model.init === 'function') {
    try {
      await model.init();
    } catch (err) {
      buildError = err;
    }
  }
  let indexes: IndexInfo[];
  try {
    indexes = await collection.indexes({ readPreference: 'primary' });
  } catch (err) {
    if (
      !opts.background &&
      (err as { code?: unknown } | null)?.code === NAMESPACE_NOT_FOUND
    ) {
      throw missing('does not exist yet, so it has no gate index', buildError);
    }
    throw err;
  }
  const onGateKeys = indexes.filter(
    (index) =>
      typeof index.key === 'object' &&
      index.key !== null &&
      isGateKey(index.key),
  );
  if (
    onGateKeys.some(
      (index) =>
        index.unique === true &&
        ACTIVE_ROWS.some((filter) =>
          isDeepStrictEqual(index.partialFilterExpression, filter),
        ),
    )
  ) {
    return;
  }
  throw missing(
    onGateKeys.length > 0
      ? `has an index on the gate keys ('${onGateKeys[0].name}') that is not unique or not partial on { active: true }`
      : 'has no gate index',
    buildError,
    opts.background
      ? ` — until it exists, ${missingGateCost(onGateKeys)} (code RESIZE_MONGO_INDEX_MISSING, logged once)`
      : '',
  );
}

/**
 * What the gate costs without its index, given the indexes on its keys. Without a unique one, only
 * adds that read before each other's insert can duplicate: a later add reads the active row. A
 * unique one over every row forbids duplicates, but finished rows collide too, so nothing queues
 * again. On any other filter, that filter decides which rows collide.
 */
function missingGateCost(onGateKeys: IndexInfo[]): string {
  const unique = onGateKeys.filter((index) => index.unique === true);
  if (unique.length === 0) {
    return 'concurrent adds can each store a duplicate active task';
  }
  return unique.some((index) => index.partialFilterExpression === undefined)
    ? 'every add after a completed task is in flight with no id and nothing is queued'
    : 'one active task per media, pipeline and queue is not guaranteed';
}

/**
 * Resolve once the model's connection is open: at once when it is, after the initial connection
 * when it is opening. A connection that is closed (never opened, or disconnected) rejects at once
 * with RESIZE_MONGO_NOT_CONNECTED, instead of a database call that would wait for Mongoose's
 * buffer timeout; one whose opening fails rejects with it when the driver gives up (its
 * `serverSelectionTimeoutMS`), naming the driver's error. A model without a Mongoose connection is
 * not checked.
 */
async function waitForConnection(
  connection: ConnectionLike | undefined,
  collection: string,
): Promise<void> {
  if (
    typeof connection?.readyState !== 'number' ||
    connection.readyState === CONNECTED
  ) {
    return;
  }
  const hint =
    'call verify() after the connection has opened (after Server.init() in a framework host)';
  if (
    connection.readyState === CONNECTING &&
    typeof connection.asPromise === 'function'
  ) {
    try {
      await connection.asPromise();
    } catch (err) {
      throw new ResizeSetupError(
        `resize: the connection of the ResizeTask collection '${collection}' failed to open (${describeError(err)}); ${hint}`,
        { code: 'RESIZE_MONGO_NOT_CONNECTED', cause: err },
      );
    }
    // Read again: the state has changed while the opening was awaited.
    if ((connection.readyState as unknown) === CONNECTED) {
      return;
    }
  }
  throw new ResizeSetupError(
    `resize: the connection of the ResizeTask collection '${collection}' is not open (Mongoose readyState ${String(connection.readyState)}); ${hint}`,
    { code: 'RESIZE_MONGO_NOT_CONNECTED' },
  );
}

/** `name: message` of an error, for a message that names it; anything else as a string. */
function describeError(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const { name, message } = err as { name?: unknown; message?: unknown };
    return `${typeof name === 'string' ? name : 'Error'}: ${String(message)}`;
  }
  return String(err);
}

// A duplicate key on the gate index: another task is in flight. A duplicate key on any other
// unique index (one a host added to its model), or one that does not say which index, is a write
// error: treating it as the gate would report every add in flight while storing nothing.
function isGateConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { code, keyPattern } = error as {
    code?: unknown;
    keyPattern?: unknown;
  };
  if (code !== 11000 || typeof keyPattern !== 'object' || keyPattern === null) {
    return false;
  }
  return isGateKey(keyPattern);
}
