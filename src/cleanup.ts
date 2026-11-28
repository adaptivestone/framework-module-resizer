// The one rule for every automatic delete. A file is deleted only after the store acknowledged the
// write that dropped it or never stored it, and a successful fresh `loadMedia`
// (`contracts/media.ts:26-27`) shows the media gone, or no preview row and not the original naming
// that ref (compared as canonical JSON, `signatures.ts:38-42`). A failed read, or a write that
// threw, keeps the file and logs its ref, as today (`previewRecorder.ts:462-498, 574-585`). A
// lagging read can only keep more files.
// Callers pass only the candidates of a write that resolved: a write that threw yields none.
// Internal: not exported from any entry.
import type { ResizeStorage } from './contracts/storage.ts';
import { logNeverThrow } from './helpers/log.ts';
import { describeRef } from './previewRecorder.ts';
import { canonicalJson } from './signatures.ts';
import type { MediaLike, ResizeLogger, StorageRef } from './types.d.ts';

export type DeletableStorage = ResizeStorage & {
  delete(ref: StorageRef): Promise<void>;
};

/** True when the storage implements the optional `delete(ref)`. */
export function hasDelete(storage: ResizeStorage): storage is DeletableStorage {
  return typeof storage.delete === 'function';
}

/** A ref's canonical JSON, or `undefined` when it cannot be encoded. */
export function refKey(ref: StorageRef): string | undefined {
  try {
    return canonicalJson({ ref });
  } catch {
    return undefined;
  }
}

/** Refs for a log line. */
function describeRefs(refs: readonly StorageRef[]): string {
  return refs.map((ref) => describeRef({ storageRef: ref })).join(', ');
}

/**
 * Each distinct ref (canonical JSON; one that cannot be encoded counts as its own) deleted in
 * turn, awaited; a rejection is collected, never thrown. `stop` is checked before each
 * `storage.delete`: once aborted, no further delete starts, and the refs not tried are in
 * neither list.
 */
export async function deleteRefs(
  storage: DeletableStorage,
  refs: readonly StorageRef[],
  stop?: AbortSignal,
): Promise<{
  deleted: StorageRef[];
  failed: { ref: StorageRef; error: unknown }[];
}> {
  const deleted: StorageRef[] = [];
  const failed: { ref: StorageRef; error: unknown }[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = refKey(ref);
    if (key !== undefined) {
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
    }
    if (stop?.aborted) {
      break;
    }
    try {
      await storage.delete(ref);
      deleted.push(ref);
    } catch (error) {
      failed.push({ ref, error });
    }
  }
  return { deleted, failed };
}

export interface CleanupArgs {
  storage: ResizeStorage;
  logger: ResizeLogger;
  enabled: boolean; // the Resizer's resolved `cleanup`
  who: string; // 'resize worker' | 'resize generate', the log prefix
  mediaId: string;
  candidates: readonly StorageRef[]; // only from a write that resolved
  fresh: MediaLike | null | undefined; // the loadMedia after that write: null gone, undefined failed or not made
  detached?: AbortSignal; // passed to deleteRefs as `stop`; no phase A caller sets it
}

/** The one rule for every automatic delete. Resolves with the refs whose delete rejected. */
export async function deleteUnreferenced(
  args: CleanupArgs,
): Promise<StorageRef[]> {
  const { storage, logger, who, mediaId, candidates, fresh } = args;
  if (!args.enabled || !hasDelete(storage) || candidates.length === 0) {
    return [];
  }
  const keep = (why: string, error?: unknown): StorageRef[] => {
    logNeverThrow(
      logger,
      `${who}: ${why}, so ${candidates.length} unreferenced preview file(s) are kept: storage refs ${describeRefs(candidates)}`,
      error,
      'warn',
    );
    return [];
  };
  if (fresh === undefined) {
    return keep(`could not reload media ${mediaId} to check`);
  }
  let toDelete = candidates;
  if (fresh !== null) {
    // The refs the media still names: its original and the rows of every Resizer and pipeline.
    const named = new Set<string>();
    try {
      for (const ref of [
        fresh.original?.storageRef,
        ...(fresh.previews ?? []).map((row) => row?.storageRef),
      ]) {
        if (ref !== null && ref !== undefined) {
          named.add(canonicalJson({ ref }));
        }
      }
    } catch (error) {
      return keep(
        `a preview row or the original of media ${mediaId} has a storage ref that cannot be read`,
        error,
      );
    }
    // A candidate whose own ref cannot be encoded cannot be compared, so it is kept, and logged.
    const unreadable: StorageRef[] = [];
    toDelete = candidates.filter((ref) => {
      const key = refKey(ref);
      if (key === undefined) {
        unreadable.push(ref);
      }
      return key !== undefined && !named.has(key);
    });
    if (unreadable.length > 0) {
      logNeverThrow(
        logger,
        `${who}: ${unreadable.length} preview file(s) of media ${mediaId} are kept because their storage ref cannot be read: storage refs ${describeRefs(unreadable)}`,
        undefined,
        'warn',
      );
    }
  }
  const { failed } = await deleteRefs(storage, toDelete, args.detached);
  for (const { ref, error } of failed) {
    logNeverThrow(
      logger,
      `${who}: could not delete the preview file ${describeRef({ storageRef: ref })} of media ${mediaId}; it stays in storage`,
      error,
      'warn',
    );
  }
  return failed.map(({ ref }) => ref);
}
