// Atomic, revision-fenced media commands through the host's Mongoose model.
import {
  type LoadedMedia,
  type MediaCommit,
  type MediaCommitResult,
  type MediaInvalidation,
  type MediaInvalidationResult,
  MediaStore,
} from '../../contracts/media.ts';
import { ResizeSetupError } from '../../errors.ts';
import {
  isImplicitCleanupTime,
  retentionOf,
} from '../../helpers/cleanupClock.ts';
import { generationKeys } from '../../helpers/mediaRevision.ts';
import { randomHex } from '../../helpers/random.ts';
import type { DeferredDelete, MediaLike, Preview } from '../../types.d.ts';
import { resolveModelOption } from './modelOption.ts';

/** The `findOneAndUpdate` options the store passes (Mongoose query options). */
export interface MongoMediaUpdateOptions {
  projection: Record<string, 1>;
  returnDocument?: 'before' | 'after';
  updatePipeline?: boolean;
  lean?: boolean;
  strictQuery?: false;
}

/** Host middleware sees one update pipeline per commit/invalidation, with plain pre-image rows. */
export interface MongoMediaModel {
  modelName?: string;
  // The store always asks for the primary. A model that is not Mongoose's must read there itself.
  findById(
    id: string,
    projection?: null,
    options?: { readPreference?: 'primary' },
  ): PromiseLike<unknown>;
  findOneAndUpdate(
    filter: object,
    update: object | object[],
    options: MongoMediaUpdateOptions,
  ): PromiseLike<unknown>;
  // Reads the server's clock. Without it a drain compares deadlines with the application's.
  aggregate?(
    pipeline: object[],
    options?: { readPreference?: 'primary' },
  ): PromiseLike<unknown[]>;
  // Mongoose's Model.castObject: cast to the schema, no write. Its typing allows a null `previews`.
  castObject?(doc: { previews: Preview[] }): { previews?: unknown[] | null };
}

export interface MongoMediaStoreOptions {
  // The host media model, or a getter called on each use (for a model registered later).
  model?: MongoMediaModel;
  getModel?: () => MongoMediaModel | null | undefined;
}

// A lagging secondary can miss the rows and cleanup entries just written. Then a revoke deletes
// nothing, or a cleanup deletes a file a row names. This wins over the connection and the schema.
const FROM_PRIMARY = { readPreference: 'primary' as const };

// Cleanup acknowledgements need only the matched id. Lean: host hooks see no partial document.
const UPDATE_ID_OPTIONS = {
  projection: { _id: 1 as const },
  lean: true,
  strictQuery: false as const,
};

// Conditional pipeline writes return their pre-image; preserve every query path under strictQuery.
const PREVIEWS_BEFORE: MongoMediaUpdateOptions = {
  projection: { previews: 1 },
  returnDocument: 'before',
  updatePipeline: true,
  lean: true,
  strictQuery: false,
};

// Validate new rows once, retaining the first occurrence of each identity. The same keys
// drive the replacement filter. Strip top-level undefined values that Mongo would store as null.
function uniqueRows(rows: Preview[]): Map<string, Preview> {
  const unique = new Map<string, Preview>();
  for (const row of rows) {
    const identity = row?.identity;
    if (typeof identity !== 'string' || identity.length === 0) {
      throw new ResizeSetupError(
        'resize: every committed preview needs a non-empty identity',
        { code: 'RESIZE_MEDIA_ROW_NOT_KEPT' },
      );
    }
    if (!unique.has(identity)) {
      unique.set(
        identity,
        Object.fromEntries(
          Object.entries(row).filter(([, value]) => value !== undefined),
        ) as Preview,
      );
    }
  }
  return unique;
}

// The stored rows a replacement removes: those whose identity is one of `remove`.
function removedRows(
  previews: unknown,
  remove: ReadonlySet<string>,
): Preview[] {
  if (!Array.isArray(previews)) {
    return [];
  }
  return (previews as unknown[]).filter((row): row is Preview => {
    const identity = (row as { identity?: unknown } | null)?.identity;
    return typeof identity === 'string' && remove.has(identity);
  });
}

// The filter a replacement adds to `{ _id }` so that it applies only while no stored row of a
// removed identity carries an `origin` and `encodeSig` pair absent from `expected` (its origin was
// not seen, or was seen but not with its encodeSig; `null` matches an absent signature), and no
// row exists of a removed identity `expected` has none of. Field operators only inside
// `$elemMatch`: Mongoose casts a logical operator there against the root schema, so on an array of
// Mixed or a plain array `strictQuery` would drop its paths (or throw). MongoDB refuses
// an empty `$nor`. Build per call because Mongoose casts a filter in place.
function fenceOf(
  remove: string[],
  expected: MediaCommit['expected']['previews'],
): object {
  if (remove.length === 0) {
    return {};
  }
  if (!Array.isArray(expected)) {
    throw new ResizeSetupError(
      'resize: commit requires the observed previews',
      {
        code: 'RESIZE_MEDIA_ROW_NOT_KEPT',
      },
    );
  }
  return {
    $nor: remove.flatMap((identity) => {
      // Each origin seen on a row of this identity, with the encodeSigs seen with it.
      const seen = new Map<string | null, Array<string | null>>();
      for (const row of expected) {
        if (row?.identity === identity) {
          const origin = row.origin ?? null;
          const sigs = seen.get(origin) ?? [];
          sigs.push(row.encodeSig ?? null);
          seen.set(origin, sigs);
        }
      }
      if (seen.size === 0) {
        return [{ previews: { $elemMatch: { identity } } }];
      }
      return [
        {
          previews: {
            $elemMatch: { identity, origin: { $nin: [...seen.keys()] } },
          },
        },
        ...[...seen].map(([origin, sigs]) => ({
          previews: {
            $elemMatch: { identity, origin, encodeSig: { $nin: sigs } },
          },
        })),
      ];
    }),
  };
}

function generationFilter(path: string, expected: number): object {
  return expected === 0
    ? { $or: [{ [path]: 0 }, { [path]: { $exists: false } }] }
    : { [path]: expected };
}

// Module-created deadlines carry a duration privately. Direct callers and custom stores
// continue to use the public absolute-Date contract.
function deadlineExpression(notBefore: Date): object {
  const retention = retentionOf(notBefore);
  return retention === undefined
    ? { $literal: notBefore }
    : { $add: ['$$NOW', retention] };
}

/** Persist the exact pre-image refs, including a same-signature concurrent replacement. */
function deferredRows(rows: object, resizer: string, notBefore: Date): object {
  const batch = randomHex();
  const readable = {
    $filter: {
      input: rows,
      as: 'candidate',
      cond: { $ne: [{ $ifNull: ['$$candidate.storageRef', null] }, null] },
    },
  };
  return {
    $map: {
      input: { $range: [0, { $size: readable }] },
      as: 'i',
      in: {
        $let: {
          vars: { row: { $arrayElemAt: [readable, '$$i'] } },
          in: {
            id: { $concat: [{ $literal: batch }, '-', { $toString: '$$i' }] },
            resizer: { $literal: resizer },
            ref: '$$row.storageRef',
            pipeline: { $ifNull: ['$$row.pipeline', 'default'] },
            notBefore: deadlineExpression(notBefore),
          },
        },
      },
    },
  };
}

// The part of a Mongoose schema verify() reads (types only: no mongoose import).
interface SchemaLike {
  path(path: string): unknown;
  pathType?(path: string): string;
  options?: { strict?: unknown };
}

const NUMERIC_DIM_TYPES = new Set(['Number', 'Int32', 'Mixed']);
const PREVIEW_DIM_TYPES = new Set([...NUMERIC_DIM_TYPES, 'Double']);

interface SchemaPathLike {
  instance?: string;
  schema?: Partial<SchemaLike>;
}

function schemaPath(
  schema: Partial<SchemaLike>,
  path: string,
): SchemaPathLike | undefined {
  return schema.path?.(path) as SchemaPathLike | undefined;
}

// Locators are driver-owned JSON. A host may keep them as Mixed, a nested schema, or
// a scalar when its driver uses scalar locators. Strict nested objects keep their own keys.
function keepsLocator(schema: Partial<SchemaLike>, path: string): boolean {
  const field = schemaPath(schema, path);
  if (!field) {
    return (
      schema.pathType?.(path) === 'nested' || schema.options?.strict === false
    );
  }
  return ['Mixed', 'Embedded', 'String', 'Number', 'Int32', 'Boolean'].includes(
    field.instance ?? '',
  );
}

// A Mixed field or an array of Mixed values can hold whole rows. A typed array must
// contain documents, since MongoDB queries and updates address fields of each row.
function checkRows(
  schema: Partial<SchemaLike>,
  path: 'previews' | 'resizeCleanup',
  missing: string[],
): void {
  const field = schemaPath(schema, path);
  if (field?.instance === 'Mixed') {
    return;
  }
  if (field?.instance !== 'Array') {
    missing.push(`${path} (Array or Mixed)`);
    return;
  }
  const rows = field.schema;
  if (typeof rows?.path !== 'function') {
    if (schemaPath(schema, `${path}.0`)?.instance !== 'Mixed') {
      missing.push(`${path} (document or Mixed elements)`);
    }
    return;
  }
  const locator = path === 'previews' ? 'storageRef' : 'ref';
  if (!keepsLocator(rows, locator)) {
    missing.push(`${path}.${locator} (Mixed, scalar or nested locator)`);
  }
  const required =
    path === 'previews'
      ? [
          'identity',
          'origin',
          'encodeSig',
          'sizeKey',
          'format',
          'contentType',
          'resizer',
          'pipeline',
          'sourceRevision',
          'generation',
          'profileStamp',
        ]
      : ['id', 'resizer', 'pipeline', 'notBefore'];
  for (const key of required) {
    const type = schemaPath(rows, key)?.instance;
    // Loose schemas preserve undeclared fields, but still cast explicitly declared ones.
    if (
      type === undefined &&
      rows.options?.strict === false &&
      rows.pathType?.(key) !== 'nested'
    ) {
      continue;
    }
    const expected = key === 'notBefore' ? 'Date' : 'String';
    if (type !== expected && type !== 'Mixed') {
      missing.push(`${path}.${key} (${expected})`);
    }
  }
  // Older host schemas may omit these optional fields. A declared path must still
  // preserve the numeric values the renderer writes and read() returns.
  if (path === 'previews') {
    for (const key of ['actualWidth', 'actualHeight']) {
      const type = schemaPath(rows, key)?.instance;
      if (
        (type === undefined && rows.pathType?.(key) === 'nested') ||
        (type !== undefined && !PREVIEW_DIM_TYPES.has(type))
      ) {
        missing.push(`${path}.${key} (Number, Double, Int32 or Mixed)`);
      }
    }
  }
}

// The preview row schema of a media model: the sub-document schema of its `previews` array, or
// undefined when the model exposes no schema or keeps `previews` as a mixed or plain array.
function previewRowSchema(
  model: MongoMediaModel,
): Partial<SchemaLike> | undefined {
  const schema = (model as { schema?: Partial<SchemaLike> }).schema;
  if (typeof schema?.path !== 'function') {
    return undefined;
  }
  const previews = schemaPath(schema, 'previews');
  const rows = previews?.instance === 'Array' ? previews.schema : undefined;
  return typeof rows?.path === 'function' ? rows : undefined;
}

// Use the host schema's automatic row id or declared default, without importing Mongoose.
function newRowId(model: MongoMediaModel, row: Preview): unknown {
  try {
    const idPath = previewRowSchema(model)?.path?.('_id') as
      | { options?: { auto?: unknown; default?: unknown } }
      | undefined;
    const made = idPath?.options?.default;
    if (made !== undefined) {
      return typeof made === 'function' ? made.call(row, row) : made;
    }
    const { base } = model as {
      base?: { Types?: { ObjectId?: new () => unknown } };
    };
    const ObjectId = base?.Types?.ObjectId;
    return idPath?.options?.auto === true && ObjectId
      ? new ObjectId()
      : undefined;
  } catch {
    return undefined;
  }
}

// Pipeline updates bypass defaults, so assign row ids before schema casting.
function withRowIds(model: MongoMediaModel, rows: Preview[]): Preview[] {
  return rows.map((row) => {
    if ((row as { _id?: unknown })._id != null) {
      return row;
    }
    const _id = newRowId(model, row);
    return _id == null ? row : ({ ...row, _id } as Preview);
  });
}

// Whether a model's preview rows are declared with `strict: false`, read once per model: a schema
// does not change once its model is compiled.
const looseRowModels = new WeakMap<object, boolean>();

function hasLooseRows(model: MongoMediaModel): boolean {
  let loose = looseRowModels.get(model);
  if (loose === undefined) {
    loose = previewRowSchema(model)?.options?.strict === false;
    looseRowModels.set(model, loose);
  }
  return loose;
}

// Loose rows keep every key, but castObject returns only the declared paths: put back each key
// of the row that its cast lacks, so a replacement stores what an append would.
function withUndeclaredKeys(cast: Preview[], rows: Preview[]): Preview[] {
  return cast.map((castRow, i) => {
    const merged: Record<string, unknown> = { ...castRow };
    for (const [key, value] of Object.entries(rows[i] ?? {})) {
      if (!Object.hasOwn(merged, key)) {
        merged[key] = value;
      }
    }
    return merged as unknown as Preview;
  });
}

// Restore the opaque storage locator after casting: its driver-owned nested keys must survive.
function withStorageRefs(cast: Preview[], rows: Preview[]): Preview[] {
  return cast.map((castRow, i) => {
    const row = rows[i];
    if (!row) {
      return castRow;
    }
    const restored: Preview = { ...castRow };
    if (Object.hasOwn(row, 'storageRef')) {
      restored.storageRef = row.storageRef;
    }
    return restored;
  });
}

export class MongoMediaStore extends MediaStore {
  readonly #model: () => MongoMediaModel;

  constructor(opts: MongoMediaStoreOptions) {
    super();
    // A model that does not resolve (e.g. a misspelled name) is a setup error, never "media
    // missing": the worker would otherwise retry every task until it is dead.
    this.#model = resolveModelOption(opts, {
      driver: 'MongoMediaStore',
      missing:
        'resize: the media model does not resolve — check the model name',
    });
  }

  protected mediaModel(): MongoMediaModel {
    return this.#model();
  }

  /** Fail before rendering when a strict host schema would discard revision state. */
  verify(): void {
    const model = this.mediaModel();
    const schema = (model as { schema?: Partial<SchemaLike> }).schema;
    if (typeof schema?.path !== 'function') {
      return;
    }
    const instance = (path: string) => schemaPath(schema, path)?.instance;
    const originalType = instance('original');
    const missing: string[] = [];
    if (originalType !== 'Mixed') {
      if (originalType !== undefined && originalType !== 'Embedded') {
        missing.push('original (document or Mixed)');
      }
      // A single nested document has its own schema, including its strictness. A plain
      // nested object is instead represented by paths on the parent schema.
      const original = schemaPath(schema, 'original')?.schema;
      if (
        !keepsLocator(
          original ?? schema,
          original ? 'storageRef' : 'original.storageRef',
        )
      ) {
        missing.push('original.storageRef (Mixed, scalar or nested locator)');
      }
      if (
        !['String', 'Mixed'].includes(instance('original.sourceRevision') ?? '')
      ) {
        missing.push('original.sourceRevision (String)');
      }
      for (const dim of ['width', 'height']) {
        if (!NUMERIC_DIM_TYPES.has(instance(`original.${dim}`) ?? '')) {
          missing.push(`original.${dim} (Number)`);
        }
      }
    }
    if (instance('resizeGenerations') !== 'Mixed') {
      missing.push('resizeGenerations (Mixed)');
    }
    checkRows(schema, 'previews', missing);
    checkRows(schema, 'resizeCleanup', missing);
    if (missing.length) {
      throw new ResizeSetupError(
        `resize: the media model ${model.modelName ? `'${model.modelName}' ` : ''}cannot keep ${missing.join(', ')} — spread the current resizeMediaSchemaFragment`,
        { code: 'RESIZE_MONGO_MEDIA_MODEL_OUTDATED' },
      );
    }
  }

  async loadMedia(mediaId: string): Promise<LoadedMedia | null> {
    const doc = (await this.mediaModel().findById(
      mediaId,
      null,
      FROM_PRIMARY,
    )) as (MediaLike & { isSelected?: (path: string) => boolean }) | null;
    if (!doc) {
      return null;
    }
    // An excluded array is not an empty array: it may hide stored rows.
    if (
      doc.isSelected?.('previews') === false ||
      !Array.isArray(doc.previews)
    ) {
      throw new ResizeSetupError(
        `resize: media ${mediaId} must be loaded with its previews array`,
      );
    }
    return doc as LoadedMedia;
  }

  async commit(args: MediaCommit): Promise<MediaCommitResult> {
    const model = this.mediaModel();
    const { expected } = args;
    if (!expected.sourceRevision) {
      throw new ResizeSetupError(
        'resize: commit requires an original sourceRevision',
        { code: 'RESIZE_MEDIA_REVISION_MISSING' },
      );
    }
    const keys = generationKeys(expected.scope);
    const rows = uniqueRows(args.rows);
    const remove = [...rows.keys()];
    const unique = withRowIds(model, [...rows.values()]);
    let written = unique;
    if (model.castObject) {
      const cast = Array.from(
        model.castObject({ previews: unique }).previews ?? [],
      ) as Preview[];
      written = withStorageRefs(
        hasLooseRows(model) ? withUndeclaredKeys(cast, unique) : cast,
        unique,
      );
    }
    const removed = {
      $filter: {
        input: { $ifNull: ['$previews', []] },
        as: 'row',
        cond: { $in: ['$$row.identity', { $literal: remove }] },
      },
    };
    const set: Record<string, unknown> = {
      previews: {
        $concatArrays: [
          {
            $filter: {
              input: { $ifNull: ['$previews', []] },
              cond: {
                $not: [{ $in: ['$$this.identity', { $literal: remove }] }],
              },
            },
          },
          { $literal: written },
        ],
      },
    };
    if (args.backfillDims) {
      const stored = {
        $and: ['width', 'height'].map((dim) => ({
          $in: [{ $type: `$original.${dim}` }, ['double', 'int', 'long']],
        })),
      };
      for (const dim of ['width', 'height'] as const) {
        set[`original.${dim}`] = {
          $cond: [
            stored,
            `$original.${dim}`,
            { $literal: args.backfillDims[dim] },
          ],
        };
      }
    }
    if (args.cleanup) {
      set.resizeCleanup = {
        $concatArrays: [
          { $ifNull: ['$resizeCleanup', []] },
          deferredRows(removed, expected.scope.resizer, args.cleanup.notBefore),
        ],
      };
    }
    const before = (await model.findOneAndUpdate(
      {
        _id: args.mediaId,
        'original.sourceRevision': expected.sourceRevision,
        ...fenceOf(remove, expected.previews),
        $and: [
          generationFilter(
            `resizeGenerations.${keys.resizer}`,
            expected.resizerGeneration,
          ),
          generationFilter(
            `resizeGenerations.${keys.pipeline}`,
            expected.pipelineGeneration,
          ),
        ],
      },
      [{ $set: set }],
      PREVIEWS_BEFORE,
    )) as { previews?: unknown } | null;
    if (!before) {
      const current = await this.loadMedia(args.mediaId);
      return {
        status: current ? 'superseded' : 'gone',
        stored: [],
        removed: [],
      };
    }
    return {
      status: 'committed',
      stored: written,
      removed: removedRows(before.previews, new Set(remove)),
    };
  }

  async invalidatePreviews(
    args: MediaInvalidation,
  ): Promise<MediaInvalidationResult> {
    const keys = generationKeys({
      resizer: args.resizer,
      pipeline: args.pipeline ?? 'default',
    });
    const generation =
      args.pipeline === undefined ? keys.resizer : keys.pipeline;
    const matches = {
      $and: [
        { $ne: ['$$row', null] },
        {
          $eq: [
            { $ifNull: ['$$row.resizer', 'default'] },
            { $literal: args.resizer },
          ],
        },
        ...(args.pipeline === undefined
          ? []
          : [
              {
                $eq: [
                  { $ifNull: ['$$row.pipeline', 'default'] },
                  { $literal: args.pipeline },
                ],
              },
            ]),
      ],
    };
    const selected = {
      $filter: {
        input: { $ifNull: ['$previews', []] },
        as: 'row',
        cond: matches,
      },
    };
    const set: Record<string, unknown> = {
      [`resizeGenerations.${generation}`]: {
        $add: [{ $ifNull: [`$resizeGenerations.${generation}`, 0] }, 1],
      },
      previews: {
        $filter: {
          input: { $ifNull: ['$previews', []] },
          as: 'row',
          cond: { $not: [matches] },
        },
      },
    };
    if (args.cleanup) {
      const pending = { $ifNull: ['$resizeCleanup', []] };
      const previous = args.revoke
        ? {
            $map: {
              input: pending,
              as: 'entry',
              in: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$$entry.resizer', { $literal: args.resizer }] },
                      ...(args.pipeline === undefined
                        ? []
                        : [
                            {
                              $eq: [
                                { $ifNull: ['$$entry.pipeline', 'default'] },
                                { $literal: args.pipeline },
                              ],
                            },
                          ]),
                    ],
                  },
                  {
                    $mergeObjects: [
                      '$$entry',
                      { notBefore: deadlineExpression(args.cleanup.notBefore) },
                    ],
                  },
                  '$$entry',
                ],
              },
            },
          }
        : pending;
      set.resizeCleanup = {
        $concatArrays: [
          previous,
          deferredRows(selected, args.resizer, args.cleanup.notBefore),
        ],
      };
    }
    const before = (await this.mediaModel().findOneAndUpdate(
      { _id: args.mediaId },
      [{ $set: set }],
      {
        ...PREVIEWS_BEFORE,
        projection: { previews: 1, resizeGenerations: 1 },
      },
    )) as MediaLike | null;
    if (!before) {
      return { status: 'gone', removed: [], generations: {} };
    }
    return {
      status: 'committed',
      removed: (before.previews ?? []).filter(
        (row) =>
          row != null &&
          (row.resizer ?? 'default') === args.resizer &&
          (args.pipeline === undefined ||
            (row.pipeline ?? 'default') === args.pipeline),
      ),
      generations: {
        ...before.resizeGenerations,
        [generation]: (before.resizeGenerations?.[generation] ?? 0) + 1,
      },
    };
  }

  /** Mongo's clock, which stamped the entries, or undefined where the model cannot tell it. */
  async #serverTime(): Promise<Date | undefined> {
    try {
      const rows = await this.mediaModel().aggregate?.(
        [{ $limit: 1 }, { $project: { _id: 0, now: '$$NOW' } }],
        FROM_PRIMARY,
      );
      const now = (rows?.[0] as { now?: unknown } | undefined)?.now;
      return now instanceof Date ? now : undefined;
    } catch {
      // A host hook that refuses the query, say: the application clock must do for this drain.
      return undefined;
    }
  }

  async pendingCleanup(
    mediaId: string,
    resizer: string,
    now: Date,
    limit: number,
  ): Promise<DeferredDelete[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('cleanup limit must be a positive safe integer');
    }
    // The whole document, as every other read: host hooks may need any field of it, and a drain
    // compares these refs with those of loadMedia. Small batches need no rotation write.
    const loaded = await this.loadMedia(mediaId);
    // A caller's absolute time is kept.
    const cutoff =
      (loaded?.resizeCleanup?.length && isImplicitCleanupTime(now)
        ? await this.#serverTime()
        : undefined) ?? now;
    const dueEntries = (media: MediaLike | null) =>
      (media?.resizeCleanup ?? []).filter(
        (entry) =>
          entry.resizer === resizer &&
          new Date(entry.notBefore).getTime() <= cutoff.getTime(),
      );
    const all = dueEntries(loaded);
    if (all.length <= limit) {
      return all;
    }
    const pending = { $ifNull: ['$resizeCleanup', []] };
    const isDue = {
      $and: [
        { $eq: ['$$entry.resizer', { $literal: resizer }] },
        { $ne: [{ $ifNull: ['$$entry.notBefore', null] }, null] },
        { $lte: ['$$entry.notBefore', { $literal: cutoff }] },
      ],
    };
    const due = { $filter: { input: pending, as: 'entry', cond: isDue } };
    // $slice accepts an int32; revoke deliberately asks for Number.MAX_SAFE_INTEGER.
    const batchSize = { $min: [limit, { $size: pending }] };
    // Rotate the selected batch before returning it, including entries a drain will keep or
    // fail to delete. The order is persisted atomically so another process, or a retry after a
    // restart, advances beyond a permanently failing first batch. Nothing is acknowledged here.
    const media = (await this.mediaModel().findOneAndUpdate(
      {
        _id: mediaId,
        resizeCleanup: { $elemMatch: { resizer, notBefore: { $lte: cutoff } } },
      },
      [
        {
          $set: {
            resizeCleanup: {
              $cond: [
                { $gt: [{ $size: due }, limit] },
                {
                  $concatArrays: [
                    {
                      $filter: {
                        input: pending,
                        as: 'entry',
                        cond: { $not: [isDue] },
                      },
                    },
                    { $slice: [due, batchSize, { $size: pending }] },
                    { $slice: [due, batchSize] },
                  ],
                },
                pending,
              ],
            },
          },
        },
      ],
      { ...PREVIEWS_BEFORE, projection: { resizeCleanup: 1 } },
    )) as MediaLike | null;
    // That document is lean. The entries keep the types of the host's schema (a Buffer, not a
    // bson Binary), as in loadMedia, which a drain compares them with, and for the storage.
    const batch = new Set(
      dueEntries(media)
        .slice(0, limit)
        .map((entry) => entry.id),
    );
    return all.filter((entry) => batch.has(entry.id));
  }

  async acknowledgeCleanup(mediaId: string, ids: string[]): Promise<void> {
    if (ids.length > 0) {
      await this.mediaModel().findOneAndUpdate(
        { _id: mediaId },
        { $pull: { resizeCleanup: { id: { $in: ids } } } },
        UPDATE_ID_OPTIONS,
      );
    }
  }
}
