// Atomic persistence and read-back diagnostics for generated previews.
import type { MediaStore, MediaWriteExpectation } from './contracts/media.ts';
import { ResizeGenerateError, ResizeSetupError } from './errors.ts';
import { logNeverThrow } from './helpers/log.ts';
import { previewScope } from './images.ts';
import { canonicalJson, locatorJson } from './signatures.ts';
import type { Preview, ResizeLogger } from './types.d.ts';

/**
 * A ref's JSON form, as the database stores it, with its keys sorted at every depth: a store can
 * hand them back in another order (a Postgres jsonb column does). Undefined when it has none.
 * Throws what `JSON.stringify` throws.
 */
function sortedRef(ref: Preview['storageRef']): string | undefined {
  const value = locatorJson(ref);
  return value === undefined ? undefined : canonicalJson(value);
}

/**
 * One uploaded locator, for a log line and to compare two refs: an opaque ref that JSON cannot
 * encode is still named. A ref is host data: when it cannot be printed either, the line must still
 * be written. Equal text means one file, so a store that reorders a ref's keys changes nothing, but
 * a value that reads back in another form (a Buffer in a custom ref, as a bson Binary) is another
 * text, so that one file counts as two.
 */
export function describeRef(row: Pick<Preview, 'storageRef'>): string {
  try {
    return sortedRef(row.storageRef) ?? String(row.storageRef);
  } catch {
    try {
      return String(row.storageRef);
    } catch {
      return '(a storage ref that cannot be printed)';
    }
  }
}

/** Uploaded locators for a log line. */
function describeRefs(previews: Preview[]): string {
  return previews.map(describeRef).join(', ');
}

// Fields a committed row must keep exactly. Read-back corruption is a driver setup failure.
const KEPT_FIELDS = [
  'origin',
  'encodeSig',
  'sizeKey',
  'format',
  'sourceRevision',
  'generation',
  'profileStamp',
  'identity',
] as const;

export type KeptField =
  | (typeof KEPT_FIELDS)[number]
  | 'contentType'
  | 'resizer'
  | 'pipeline'
  | 'storageRef';

// What a read finds a row by, so the fields that tell one size key's row from another's.
const READ_FIELDS: ReadonlySet<KeptField> = new Set([
  'sizeKey',
  'format',
  'resizer',
  'pipeline',
]);

/** A written row a reload holds in another form, and the fields of the closest row there. */
export interface RowNotKept {
  identity: string;
  fields: KeptField[];
}

/**
 * The fields `held` differs from `row` in, or undefined when a row cannot be read: rows and refs
 * are host data, and a getter can throw. Such a row says nothing about a write.
 */
function differences(held: Preview, row: Preview): KeptField[] | undefined {
  try {
    const fields: KeptField[] = KEPT_FIELDS.filter(
      (field) => held[field] !== row[field],
    );
    // A read cannot serve a row without one, but takes any: a store's own form of it still works.
    if (!held.contentType) {
      fields.push('contentType');
    }
    // A read finds a row by these too, with their defaults: a store that loses one makes that read
    // miss the row.
    const [own, wrote] = [previewScope(held), previewScope(row)];
    if (own.resizer !== wrote.resizer) {
      fields.push('resizer');
    }
    if (own.pipeline !== wrote.pipeline) {
      fields.push('pipeline');
    }
    return fields;
  } catch {
    return undefined;
  }
}

const readMisses = (fields: KeptField[]): number =>
  fields.filter((field) => READ_FIELDS.has(field)).length;

/**
 * Which ref group a row belongs to: its ref as JSON with sorted keys, `null` when it holds no ref,
 * undefined when it cannot be told apart from another (a ref JSON cannot encode, or a row that
 * cannot be read).
 */
function refGroup(row: Preview): string | null | undefined {
  try {
    return row.storageRef == null ? null : sortedRef(row.storageRef);
  } catch {
    return undefined;
  }
}

/** A row a reload holds under a written row's ref, with the fields it differs in. */
interface HeldRow {
  held: Preview;
  fields: KeptField[];
}

/** A written row beside what a reload holds for it. */
interface WrittenRow {
  row: Preview;
  // The rows under its storageRef that can be read.
  under: HeldRow[];
  // Nothing is under its ref, and a row with every compared field as written came back without a
  // ref. Matching on what a read uses alone is not enough: an old row with no ref and no
  // signatures, of the same size and format, would count, and a healthy store would dead-letter.
  lostRef: boolean;
}

/** The written rows that can be judged. With nothing written, no row read back is touched. */
function compareWritten(
  written: readonly Preview[],
  readBack: readonly Preview[] | null | undefined,
): WrittenRow[] {
  if (written.length === 0) {
    return [];
  }
  const groups = new Map<string | null, Preview[]>();
  for (const held of readBack ?? []) {
    const key = refGroup(held);
    if (key !== undefined) {
      groups.set(key, [...(groups.get(key) ?? []), held]);
    }
  }
  return written.flatMap((row) => {
    const key = refGroup(row);
    if (key == null) {
      return [];
    }
    const under = (groups.get(key) ?? []).flatMap((held) => {
      const fields = differences(held, row);
      return fields ? [{ held, fields }] : [];
    });
    const lostRef =
      !groups.has(key) &&
      (groups.get(null) ?? []).some(
        (held) => differences(held, row)?.length === 0,
      );
    return [{ row, under, lostRef }];
  });
}

/** Whether a read-back row holds the written row's `identity`; undefined when it cannot be read. */
function sameIdentity(held: Preview, row: Preview): boolean | undefined {
  try {
    return held.identity === row.identity;
  } catch {
    return undefined;
  }
}

/** Whether `a` is closer to `row` than `b`, in the order rowsNotKept states. */
function isCloser(a: HeldRow, b: HeldRow, row: Preview): boolean {
  const order =
    readMisses(a.fields) - readMisses(b.fields) ||
    a.fields.length - b.fields.length ||
    Number(sameIdentity(b.held, row) === true) -
      Number(sameIdentity(a.held, row) === true);
  return order < 0;
}

/**
 * The `written` rows the store did not keep as written, judged by the rows `readBack` holds under
 * each one's storageRef. No row under a ref says nothing: the reload may lag, and a store that
 * reshapes its refs is not detected. A row with every compared field as written, and no ref at all,
 * says the store lost the ref. A row or a ref that cannot be read is skipped. A content-addressed
 * store can return one ref for two rows with equal bytes, so a written row is kept when any row of
 * its group matches it; when none does, the fields named are those of the group's closest row: the
 * fewest differences in what a read finds a row by (another size key's row can differ in one field
 * too), then the fewest differences, then a matching `identity`, which decides nothing else, then
 * the first, since a list of "fields no row holds" can come out empty.
 */
export function rowsNotKept(
  written: readonly Preview[],
  readBack: readonly Preview[] | null | undefined,
): RowNotKept[] {
  const notKept: RowNotKept[] = [];
  for (const { row, under, lostRef } of compareWritten(written, readBack)) {
    if (lostRef) {
      notKept.push({ identity: String(row.identity), fields: ['storageRef'] });
      continue;
    }
    let closest: HeldRow | undefined;
    for (const candidate of under) {
      if (!closest || isCloser(candidate, closest, row)) {
        closest = candidate;
      }
    }
    // No group: nothing to judge. An empty list: some row of the group matches.
    if (closest && closest.fields.length > 0) {
      notKept.push({ identity: String(row.identity), fields: closest.fields });
    }
  }
  return notKept;
}

export interface PreviewRecorderDeps {
  media: MediaStore;
  logger: ResizeLogger;
}

export interface RecordOptions {
  expectation: MediaWriteExpectation;
  cleanup?: { notBefore: Date };
  backfillDims?: { width: number; height: number };
  detached?: AbortSignal;
}

export type RecordResult =
  | {
      status: 'committed' | 'superseded' | 'gone';
      stored: Preview[];
      removed: Preview[];
      failure?: undefined;
    }
  | {
      status?: undefined;
      stored: Preview[];
      removed: Preview[];
      failure: { error: unknown };
    };

/** One atomic commit. An unknown write outcome never authorizes deletion of its uploads. */
export class PreviewRecorder {
  readonly #deps: PreviewRecorderDeps;
  constructor(deps: PreviewRecorderDeps) {
    this.#deps = deps;
  }

  async record(
    mediaId: string,
    rows: Preview[],
    opts: RecordOptions,
  ): Promise<RecordResult> {
    const fail = (error: unknown): RecordResult => {
      logNeverThrow(
        this.#deps.logger,
        `resize: preview commit of media ${mediaId} was not confirmed; keep uploaded storage refs ${describeRefs(rows)}`,
        error,
        'warn',
      );
      return { stored: [], removed: [], failure: { error } };
    };
    if (opts.detached?.aborted) {
      return fail(
        new ResizeGenerateError({
          mediaId,
          failed: rows.length,
          requested: rows.length,
          code: 'RESIZE_WORKER_INCOMPLETE',
          message: `resize: task for media ${mediaId} was detached before its commit`,
        }),
      );
    }
    try {
      const result = await this.#deps.media.commit({
        mediaId,
        expected: opts.expectation,
        rows,
        backfillDims: opts.backfillDims,
        cleanup: opts.cleanup,
      });
      if (
        !result ||
        !['committed', 'superseded', 'gone'].includes(result.status) ||
        !Array.isArray(result.stored) ||
        !Array.isArray(result.removed) ||
        (result.status !== 'committed' &&
          (result.stored.length > 0 || result.removed.length > 0))
      ) {
        throw new ResizeSetupError(
          'resize: media.commit must return a valid atomic status, stored rows and removed rows',
          { code: 'RESIZE_MEDIA_COMMIT_RESULT_INVALID', retryable: false },
        );
      }
      if (result.status !== 'committed') {
        return { status: result.status, stored: [], removed: [] };
      }
      const kept = new Set(result.stored.map((row) => row?.identity));
      if (
        rows.some(
          (row) => typeof row.identity !== 'string' || !kept.has(row.identity),
        )
      ) {
        throw new ResizeSetupError(
          'resize: committed media result omitted a requested preview identity',
          { code: 'RESIZE_MEDIA_COMMIT_RESULT_INVALID', retryable: false },
        );
      }
      const seen = new Set<string>();
      const stored = rows.filter((row) => {
        const id = row.identity as string;
        if (seen.has(id)) {
          return false;
        }
        seen.add(id);
        return true;
      });
      return { status: 'committed', stored, removed: result.removed };
    } catch (error) {
      return fail(error);
    }
  }
}
