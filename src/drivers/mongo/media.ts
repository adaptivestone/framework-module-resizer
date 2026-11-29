// MongoMediaStore: the host's media documents in MongoDB, through the host's media model (its
// schema spreads resizeMediaSchemaFragment). Each appended preview row is one conditional write, so
// of two workers that rendered the same preview identity only one stores its row; a replacement is
// one write per call that removes and stores rows by identity together.
import { MediaStore, type ReplacedPreviews } from '../../contracts/media.ts';
import { ResizeSetupError } from '../../errors.ts';
import type { MediaLike, Preview, ResizeLogger } from '../../types.d.ts';
import { resolveModelOption } from './modelOption.ts';

/** The `findOneAndUpdate` options the store passes (Mongoose query options). */
export interface MongoMediaUpdateOptions {
  projection: Record<string, 1>;
  returnDocument?: 'before' | 'after';
  updatePipeline?: boolean;
  lean?: boolean;
  strictQuery?: false;
}

/**
 * The media model methods the store calls (any Mongoose model has them). Writes go through
 * `findOneAndUpdate`, so the host's findOneAndUpdate middleware sees them; it resolves with the
 * matched document projected as asked (appendPreviews asks for its `_id` only; replacePreviews for
 * its `previews` before the write, as a plain object) or null. replacePreviews sends an update
 * pipeline (an array update) through `findOneAndUpdate`, so host middleware on that hook must
 * accept an array update. When the model also exposes its `schema`, verify() checks it keeps the
 * preview fields the store relies on, and with its `base` (the Mongoose instance) replacePreviews
 * stores the `_id` an appended row would get.
 */
export interface MongoMediaModel {
  modelName?: string;
  findById(id: string): PromiseLike<unknown>;
  findOneAndUpdate(
    filter: object,
    update: object | object[],
    options: MongoMediaUpdateOptions,
  ): PromiseLike<unknown>;
  // Mongoose's Model.castObject: cast to the schema, no write. Its typing allows a null `previews`.
  castObject?(doc: { previews: Preview[] }): { previews?: unknown[] | null };
}

export interface MongoMediaStoreOptions {
  // The host media model, or a getter called on each use (for a model registered later).
  model?: MongoMediaModel;
  getModel?: () => MongoMediaModel | null | undefined;
  logger?: ResizeLogger; // default: console
}

// Each append write asks for the matched document's id only, not the whole media document.
// `strictQuery: false` keeps its filter whole: on loose rows (`strict: false`) that do not declare
// `identity`, `strictQuery` would drop the identity check, storing a second row of an identity, or
// throw.
const APPEND_OPTIONS = {
  projection: { _id: 1 as const },
  strictQuery: false as const,
};

// A replacement reads the rows it removes from the document as it was before the write, in the
// same write. Mongoose refuses an update pipeline unless `updatePipeline` is set. `strictQuery:
// false` keeps the fence whole on loose rows (`strict: false`) that declare neither signature:
// `strictQuery` would drop both from the filter, refusing every replace, or throw.
const PREVIEWS_BEFORE: MongoMediaUpdateOptions = {
  projection: { previews: 1 },
  returnDocument: 'before',
  updatePipeline: true,
  lean: true,
  strictQuery: false,
};

// The rows a replacement writes: the first row per identity (a row without an identity cannot be
// de-duplicated and is kept), each without its undefined-valued keys, which the driver would store
// as null. Only top-level keys are stripped: nested storage refs come from drivers that omit
// absent keys.
function uniqueRows(rows: Preview[]): Preview[] {
  const seen = new Set<string>();
  const unique: Preview[] = [];
  for (const row of rows) {
    if (typeof row.identity === 'string') {
      if (seen.has(row.identity)) {
        continue;
      }
      seen.add(row.identity);
    }
    unique.push(
      Object.fromEntries(
        Object.entries(row).filter(([, value]) => value !== undefined),
      ) as Preview,
    );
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
// Mixed or a plain array `strictQuery` would drop its paths (or throw). Nothing when there is no
// `expected`, or no identity is removed: MongoDB refuses an empty `$nor`. Built per call: Mongoose
// casts a filter in place.
function fenceOf(remove: string[], expected: Preview[] | undefined): object {
  if (expected === undefined || remove.length === 0) {
    return {};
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

// The part of a Mongoose schema verify() reads (types only: no mongoose import).
interface SchemaLike {
  path(path: string): unknown;
  pathType?(path: string): string;
  options: { strict?: unknown };
}

/** What keeps a strict `original` from storing the measured dimensions as numbers. */
interface OriginalDims {
  /** The dimensions it does not declare (`width`, `height`). */
  missing: string[];
  /** The dimensions it declares with a type that does not read back as a number, with that type. */
  mistyped: Array<{ dim: string; type: string }>;
  /** Whether its strict mode is `'throw'`: Mongoose rejects the update instead of dropping them. */
  rejects: boolean;
}

// The schema types of a dimension that keep the backfilled number a JS number on read: Mixed keeps
// it as given, and Int32 casts and reads back as a number (Double and Decimal128 read back as bson
// objects on a document, which freshness cannot read).
const NUMERIC_DIM_TYPES = new Set(['Number', 'Int32', 'Mixed']);

/**
 * How an `original` keeps the backfill `$set` of the measured dimensions from storing them as
 * numbers: `original` declared as nested paths (the root schema's strict mode applies), or as a
 * single sub-schema (its own strict mode applies). Unless that mode is `strict: false`, an
 * undeclared dimension is dropped, or rejected under `strict: 'throw'`. Whatever the mode, a
 * dimension declared with a type that does not read back as a number (NUMERIC_DIM_TYPES) is cast
 * to it, or rejected when it cannot be cast. A Mixed `original`, one not declared, or a model
 * without a schema gives nothing.
 */
function originalDims(model: MongoMediaModel): OriginalDims | undefined {
  const schema = (model as { schema?: Partial<SchemaLike> }).schema;
  if (typeof schema?.path !== 'function') {
    return undefined;
  }
  let owner: Partial<SchemaLike>;
  let prefix: string;
  if (
    typeof schema.pathType === 'function' &&
    schema.pathType('original') === 'nested'
  ) {
    owner = schema;
    prefix = 'original.';
  } else {
    const sub = (
      schema.path('original') as { schema?: Partial<SchemaLike> } | undefined
    )?.schema;
    if (typeof sub?.path !== 'function') {
      return undefined;
    }
    owner = sub;
    prefix = '';
  }
  const strict = owner.options?.strict;
  const found: OriginalDims = {
    missing: [],
    mistyped: [],
    rejects: strict === 'throw',
  };
  for (const dim of ['width', 'height']) {
    const path = owner.path?.(`${prefix}${dim}`) as
      | { instance?: unknown }
      | undefined;
    if (!path) {
      // A loose schema stores an undeclared dimension as given.
      if (strict !== false) {
        found.missing.push(dim);
      }
    } else if (
      typeof path.instance === 'string' &&
      !NUMERIC_DIM_TYPES.has(path.instance)
    ) {
      found.mistyped.push({ dim, type: path.instance });
    }
  }
  return found.missing.length > 0 || found.mistyped.length > 0
    ? found
    : undefined;
}

/** The verify() warning for what originalDims() found. */
function originalDimsWarning(
  modelName: string | undefined,
  { missing, mistyped, rejects }: OriginalDims,
): string {
  const named = (dims: string[]) =>
    dims.map((dim) => `original.${dim}`).join(' and ');
  const problems: string[] = [];
  const effects: string[] = [];
  if (missing.length > 0) {
    problems.push(
      `has no ${named(missing)} field${missing.length > 1 ? 's' : ''}`,
    );
    effects.push(
      rejects
        ? "Mongoose rejects the update that records the original's dimensions the worker measures (its strict: 'throw'), so such a task fails and is retried without storing its previews"
        : "Mongoose drops the original's dimensions the worker measures",
    );
  }
  if (mistyped.length > 0) {
    const types = [...new Set(mistyped.map(({ type }) => type))];
    const declared =
      types.length === 1
        ? `${named(mistyped.map(({ dim }) => dim))} as ${types[0]}`
        : mistyped
            .map(({ dim, type }) => `original.${dim} as ${type}`)
            .join(' and ');
    problems.push(`declares ${declared}, not Number`);
    effects.push(
      `Mongoose either stores the dimensions the worker measures as ${types.join(' and ')} or, when it cannot cast them to that type, rejects the update that records them, so such a task fails and is retried without storing its previews; either way freshness cannot read them as numbers`,
    );
  }
  const fix = [...missing, ...mistyped.map(({ dim }) => dim)]
    .map((dim) => `${dim}: { type: Number }`)
    .join(' and ');
  return `resize: the media model ${modelName ? `'${modelName}' ` : ''}${problems.join(' and ')}, so ${effects.join('; ')}, and every read queues a task that downloads the original again — spread the current resizeMediaSchemaFragment into the media model's schema, or ${mistyped.length > 0 ? `declare ${fix} in` : `add ${fix} to`} its original`;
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
  const previews = schema.path('previews') as
    | { instance?: string; schema?: Partial<SchemaLike> }
    | undefined;
  const rows = previews?.instance === 'Array' ? previews.schema : undefined;
  return typeof rows?.path === 'function' ? rows : undefined;
}

// The `_id` a row appended through `$push` would get: `$push` casts its row, so it gets the
// schema's automatic id or the default of a declared `_id`. Anything else gets none: no `_id` path
// (`_id: false`, a mixed or plain array, a model without a schema), `auto: false`, a declared `_id`
// with no default. The class is the model's own Mongoose instance's, so no import of mongoose here.
// A default is the host's code, run here on a plain row where Mongoose runs it on a subdocument
// (`this.get()`, `this.parent()`), so it can fail where an append does not. A failure here gives no
// `_id`, which is what 0.3.0 wrote, and must not fail a task that writing none would complete.
function appendedRowId(model: MongoMediaModel, row: Preview): unknown {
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

// Mongoose does not cast an update pipeline, so nothing generates an `_id` on the rows a
// replacement writes, and a row stored without one would read a new random id on every load. Each
// row gets what an appended row would; an `_id` it already carries stays.
function withRowIds(model: MongoMediaModel, rows: Preview[]): Preview[] {
  return rows.map((row) => {
    if ((row as { _id?: unknown })._id != null) {
      return row;
    }
    const _id = appendedRowId(model, row);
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

// Every cast row, strict or loose, gets back the `storageRef` and `filters` it was given. The
// module treats both as opaque: the storage ref is the driver's locator (its keys, such as a
// grouping namespace, are not the module's to drop), and the filters are canonicalised by the
// module and part of the preview identity (a cast could change their types and break the identity
// match on read). castObject keeps only the declared paths at every depth, so a schema that
// declares either as a nested shape would otherwise store a part of it.
function withOpaqueValues(cast: Preview[], rows: Preview[]): Preview[] {
  return cast.map((castRow, i) => {
    const row = rows[i];
    if (!row) {
      return castRow;
    }
    const restored: Preview = { ...castRow };
    if (Object.hasOwn(row, 'storageRef')) {
      restored.storageRef = row.storageRef;
    }
    if (Object.hasOwn(row, 'filters')) {
      restored.filters = row.filters;
    }
    return restored;
  });
}

// The preview row paths verify() requires, each with what is lost when Mongoose strips it.
const REQUIRED_ROW_PATHS: ReadonlyArray<[path: string, lost: string]> = [
  ['identity', 'a preview rendered twice would be stored twice'],
  ['origin', 'a preview would not record the original it was made from'],
  [
    'encodeSig',
    'a preview would not record the encode settings it was made with',
  ],
  ['sizeKey', 'a read would never find a preview by its size'],
  ['format', 'a read would never find a preview by its format'],
  ['contentType', 'a read could never serve a preview'],
  ['storageRef', 'a read would have no file to serve'],
];

// Whether strict rows declare `path`. Mongoose's path() gives nothing for a shape declared as
// nested paths, though the rows keep what that shape declares. Only `storageRef` may be such a
// shape, being the driver's own object: every other required field is a string, so a nested one
// can never hold what the worker writes.
function declaresRowPath(rows: Partial<SchemaLike>, path: string): boolean {
  return (
    Boolean(rows.path?.(path)) ||
    (path === 'storageRef' && rows.pathType?.(path) === 'nested')
  );
}

export class MongoMediaStore extends MediaStore {
  readonly #model: () => MongoMediaModel;
  readonly #logger: ResizeLogger;
  #warnedFit = false;
  #warnedOriginal = false;

  constructor(opts: MongoMediaStoreOptions) {
    super();
    // A model that does not resolve (e.g. a misspelled name) is a setup error, never "media
    // missing": the worker would otherwise retry every task until it is dead.
    this.#model = resolveModelOption(opts, {
      driver: 'MongoMediaStore',
      missing:
        'resize: the media model does not resolve — check the model name',
    });
    this.#logger = opts.logger ?? console;
  }

  protected mediaModel(): MongoMediaModel {
    return this.#model();
  }

  /**
   * Startup check: the media model must resolve, and its preview rows must keep `identity`,
   * `origin`, `encodeSig`, `sizeKey`, `format`, `contentType` and `storageRef`. Only rows declared
   * as sub-documents with a strict shape lose them (Mongoose strict mode strips an undeclared field
   * from every row: without `identity` every worker that renders a variant would add its own row,
   * without the signatures no row could say what it was made from, and without the last four no
   * read could serve a row); a mixed or plain array, or rows with `strict: false`, keep any field.
   * A `storageRef` may be Mixed, or a strict sub-schema or nested paths that declare every key of
   * the driver's ref: strict rows drop the rest, and this check cannot tell, since the key set is
   * the driver's own. Such rows without `fit` only get a warning, once per store: freshness still
   * holds without it. `bytes` and `createdAt` are informational and not checked. A strict `original`
   * without `width` or `height`, or any `original` declaring one with a type that does not read
   * back as a number (not Number, Int32 or Mixed), also gets one warning per store (it does not
   * throw, so a setup that passed before keeps passing): Mongoose drops the dimensions the worker
   * measures (rejects them under `strict: 'throw'`), stores them with that type, or rejects them
   * when it cannot cast them, so every read queues a task that downloads the original again.
   */
  verify(): void {
    const model = this.mediaModel();
    const dims = originalDims(model);
    if (dims && !this.#warnedOriginal) {
      this.#warnedOriginal = true;
      this.#logger.warn(originalDimsWarning(model.modelName, dims));
    }
    const rows = previewRowSchema(model);
    if (!rows?.path || rows.options?.strict === false) {
      return;
    }
    const missing = REQUIRED_ROW_PATHS.filter(
      ([path]) => !declaresRowPath(rows, path),
    );
    if (missing.length > 0) {
      const fields = missing.map(([path]) => `previews.${path}`);
      const named =
        fields.length > 1
          ? `${fields.slice(0, -1).join(', ')} and ${fields.at(-1)} fields`
          : `${fields[0]} field`;
      const lost = missing.map(([, why]) => why).join('; ');
      throw new ResizeSetupError(
        `resize: the media model ${model.modelName ? `'${model.modelName}' ` : ''}has no ${named}, so Mongoose would drop ${missing.length > 1 ? 'them' : 'it'} and ${lost} — spread the current resizeMediaSchemaFragment into the media model's schema`,
        { code: 'RESIZE_MONGO_MEDIA_MODEL_OUTDATED' },
      );
    }
    if (!rows.path('fit') && !this.#warnedFit) {
      this.#warnedFit = true;
      this.#logger.warn(
        `resize: the media model ${model.modelName ? `'${model.modelName}' ` : ''}has no previews.fit field, so Mongoose drops it and a stored row no longer says whether it is a fit preview — spread the current resizeMediaSchemaFragment into the media model's schema, or add fit: { type: Boolean } to its preview rows`,
      );
    }
  }

  async loadMedia(mediaId: string): Promise<MediaLike | null> {
    return (await this.mediaModel().findById(mediaId)) as MediaLike | null;
  }

  async appendPreviews(
    mediaId: string,
    previews: Preview[],
    backfillDims?: { width: number; height: number },
  ): Promise<Preview[]> {
    const model = this.mediaModel();
    // When the worker measured the original, set its dimensions first: a reader that sees the
    // previews then sees the dimensions too. Applied whether or not any preview is stored, and only
    // while the pair is not stored, the rule of storedDims(), so the dimensions of the bytes that
    // were rendered cannot land on an original the host swapped in meanwhile. The three $type names
    // are what reads back as a number: 'number' also matches Decimal128, which storedDims() cannot
    // read. Two originals without dimensions swapped during one render still get the first one's
    // pair: closing that needs the measured ref in the filter, an exact BSON match that could
    // silently stop every backfill. `strictQuery: false` keeps the filter whole, as in
    // MongoLockStore; Mongoose casts `$or` in place, so the filter is built per call.
    if (backfillDims) {
      await model.findOneAndUpdate(
        {
          _id: mediaId,
          $or: [
            {
              'original.width': { $not: { $type: ['double', 'int', 'long'] } },
            },
            {
              'original.height': { $not: { $type: ['double', 'int', 'long'] } },
            },
          ],
        },
        {
          $set: {
            'original.width': backfillDims.width,
            'original.height': backfillDims.height,
          },
        },
        APPEND_OPTIONS,
      );
    }
    // One conditional write per preview: the filter and the push are atomic on the document, so of
    // two workers that rendered the same identity only one stores its row (the other matches
    // nothing: null). A preview without an identity is always stored, and a row stored before rows
    // carried one never blocks a new row. Missing media matches nothing: a silent no-op.
    const stored: Preview[] = [];
    for (const preview of previews) {
      const filter =
        preview.identity === undefined
          ? { _id: mediaId }
          : { _id: mediaId, 'previews.identity': { $ne: preview.identity } };
      const matched = await model.findOneAndUpdate(
        filter,
        { $push: { previews: preview } },
        APPEND_OPTIONS,
      );
      if (matched) {
        stored.push(preview);
      }
    }
    return stored;
  }

  /**
   * One update pipeline per call: it keeps the stored rows whose identity is not replaced and
   * appends the new ones, so a reader never sees the media with neither the old nor the new row,
   * and of two concurrent replacements of one identity one row is left. The rows removed come from
   * the same write's pre-image, not from a read before it. Mongoose does not cast an update
   * pipeline, so the rows are cast to the schema first when the model can (strict rows lose the
   * keys their schema does not declare, loose rows keep them, as with appendPreviews; `storageRef`
   * and `filters` are stored as given, cast or not); a value that cannot be cast rejects with
   * Mongoose's ValidationError before anything is written. A row it writes stores an `_id` exactly
   * when an appended row would: the schema's automatic id or the default of a declared `_id`, on a
   * model that exposes its `schema` and `base`, as any Mongoose model does; when working that out
   * fails, it stores none. With `opts.expected`, the same write's filter fences it: it matches only
   * while every stored row of a removed identity carries a signature pair of `expected`, and no
   * row exists of a removed identity `expected` has none of, so a late replace over rows that
   * changed since the caller's task started writes nothing and resolves like a gone media.
   */
  async replacePreviews(
    mediaId: string,
    identities: string[],
    rows: Preview[],
    opts?: { expected?: Preview[] },
  ): Promise<ReplacedPreviews> {
    const model = this.mediaModel();
    const unique = withRowIds(model, uniqueRows(rows));
    // A copy: Mongoose casts into its own array type, and callers get plain arrays.
    let written = unique;
    if (model.castObject) {
      const cast = Array.from(
        model.castObject({ previews: unique }).previews ?? [],
      ) as Preview[];
      written = withOpaqueValues(
        hasLooseRows(model) ? withUndeclaredKeys(cast, unique) : cast,
        unique,
      );
    }
    const remove = [
      ...new Set([
        ...identities,
        ...rows.flatMap((row) =>
          typeof row.identity === 'string' ? [row.identity] : [],
        ),
      ]),
    ];
    // Both lists are literals: inside an expression a string that starts with `$` would be read
    // as a field path, and resizer and pipeline names are the host's own strings.
    const update = [
      {
        $set: {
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
        },
      },
    ];
    const before = (await model.findOneAndUpdate(
      { _id: mediaId, ...fenceOf(remove, opts?.expected) },
      update,
      PREVIEWS_BEFORE,
    )) as { previews?: unknown } | null;
    if (!before) {
      return { stored: [], removed: [] };
    }
    return {
      stored: written,
      removed: removedRows(before.previews, new Set(remove)),
    };
  }
}
