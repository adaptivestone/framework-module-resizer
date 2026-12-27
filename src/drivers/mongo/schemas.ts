// The Mongo queue's schemas as plain data: field definitions and indexes for ResizeTask (the queue)
// and ResizeLock (its locks). The single source of truth for createResizeModels() and the
// framework's ResizeTaskModel. No imports: 'ObjectId' and 'Mixed' are mongoose's string aliases.

/** Schema options both models use (the framework BaseModel defaults). */
export const resizeSchemaOptions = {
  timestamps: true,
  minimize: false,
} as const;

/** ResizeTask fields. `mediaModelName` is the populate ref of `fileId`. */
export function resizeTaskFields(mediaModelName: string) {
  return {
    fileId: { type: 'ObjectId', ref: mediaModelName, required: true },
    // The registered pipeline the worker runs for this task.
    pipeline: { type: String, default: 'default' },
    // The Resizer that queued the task and the named queue it waits in.
    resizer: { type: String, default: 'default' },
    queue: { type: String, default: 'default' },
    // True while the task is the gate of its Resizer, media, pipeline and queue: from add() until
    // it completes, or until the next add() takes over a dead task whose cooldown has passed. Only
    // add() sets it true, so rows written before the gate never hold it.
    active: { type: Boolean, default: false },
    // A dead task keeps the gate until then.
    cooldownUntil: { type: Date },
    // The requested variants (MissingPreview shape); the worker computes the stored Preview rows.
    previews: [
      {
        // A queued variant is identified by its six fields, not a generated subdocument id.
        _id: false,
        profile: { type: String, required: true },
        sizeKey: { type: String, required: true },
        format: { type: String, required: true },
        recipe: { type: String, required: true },
        sourceRevision: { type: String, required: true },
        generation: { type: String, required: true },
      },
    ],
    status: {
      type: String,
      enum: ['pending', 'processing', 'completed', 'dead'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    demandVersion: { type: Number, default: 0 },
    // When the task may next be claimed: now for a new or released task, the retry time after a
    // failure, the end of the lease while a worker holds it. Claims take the earliest due task.
    availableAt: { type: Date, default: Date.now },
    leasedBy: { type: String },
    leaseToken: { type: String }, // fencing token of the current lease
    leaseExpiresAt: { type: Date }, // the current lease ends; null while the task waits
    completedAt: { type: Date },
    deadAt: { type: Date },
    // When the latest delivery started (every claim sets it), and when the task completed or was
    // dead-lettered. For inspection only: the queue never reads them, so a model without them
    // loses the times and nothing else.
    startedAt: { type: Date },
    finishedAt: { type: Date },
    error: { type: String },
  } as const;
}

type IndexSpec = readonly [Record<string, 1 | -1>, Record<string, unknown>?];

/** The keys of the gate index; the task queue tells its duplicate key from any other by them. */
export const gateIndexKeys = {
  resizer: 1,
  fileId: 1,
  pipeline: 1,
  queue: 1,
} as const;

/**
 * The gate index's options: one active row per gate, and rows that are not active never block.
 * MongoTaskQueue.verify() requires an index on the gate keys with exactly these.
 */
export const gateIndexOptions = {
  unique: true,
  partialFilterExpression: { active: true },
} as const;

/** ResizeTask indexes. Create them through your migration process; the module never does. */
export const resizeTaskIndexes: readonly IndexSpec[] = [
  // Completed rows expire after 24 h.
  [
    { completedAt: 1 },
    {
      expireAfterSeconds: 86400,
      partialFilterExpression: { status: 'completed' },
    },
  ],
  // Dead rows are kept ~30 days for inspection. To run one again, see "Retrying a dead task" in
  // the README's Operations.
  [
    { deadAt: 1 },
    {
      expireAfterSeconds: 2592000,
      partialFilterExpression: { status: 'dead' },
    },
  ],
  // Claim hot path: a worker consumes one queue, the earliest due task first. Tasks in backoff and
  // live leases lie outside the claim's bounds, so a claim reads about one document.
  [{ queue: 1, status: 1, availableAt: 1 }],
  // Processing tasks by lease end, to find stuck leases (the claim does not need it). The partial
  // filter, not sparseness, scopes it.
  [
    { leaseExpiresAt: 1 },
    { partialFilterExpression: { status: 'processing' } },
  ],
  // Per-media task lookup, newest first.
  [{ fileId: 1, createdAt: -1 }],
  // The gate: at most one active task per Resizer, media, pipeline and queue. add() inserts an
  // active row, so a duplicate key on this index means another task is in flight; rows that are
  // not active (finished, taken over, or written before the gate) never block a new task.
  [gateIndexKeys, gateIndexOptions],
];

/** ResizeLock fields: the lock key is the document id; `owner` is who holds the lock. */
export const resizeLockFields = {
  _id: { type: String, required: true },
  owner: { type: String },
  expiredAt: { type: Date, required: true },
} as const;

/** ResizeLock indexes: MongoDB removes a lock once it expires. */
export const resizeLockIndexes: readonly IndexSpec[] = [
  [{ expiredAt: 1 }, { expireAfterSeconds: 0 }],
];
