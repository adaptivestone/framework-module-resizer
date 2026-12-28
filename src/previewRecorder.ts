// Atomic persistence of generated previews.
import type { MediaStore, MediaWriteExpectation } from './contracts/media.ts';
import { ResizeGenerateError, ResizeSetupError } from './errors.ts';
import { logNeverThrow } from './helpers/log.ts';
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
