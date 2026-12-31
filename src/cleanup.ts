// The one rule for every automatic delete. A file is deleted only after the store acknowledged the
// write that dropped it or never stored it, and a successful fresh `loadMedia` shows the media
// gone, or no preview row and not the original naming that ref (compared by `refKey`). A
// failed read keeps the file and logs its ref; a write that threw keeps it too, and the recorder
// logs its ref. A read that lags can only keep more files when it comes from the primary: a
// secondary that has not received a new media reads it as gone, and one without a new original or
// row cannot show that it names the file, so the media model must be read from the primary.
// Callers pass only the candidates of a write that resolved: a write that threw yields none.
// Internal: not exported from any entry.

import type { MediaStore } from './contracts/media.ts';
import type { ResizeStorage } from './contracts/storage.ts';
import { ResizeSetupError } from './errors.ts';
import { cleanupNow } from './helpers/cleanupClock.ts';
import { logNeverThrow } from './helpers/log.ts';
import { describeRef } from './previewRecorder.ts';
import { canonicalJson, locatorJson } from './signatures.ts';
import type { MediaLike, ResizeLogger, StorageRef } from './types.d.ts';

export type DeletableStorage = ResizeStorage & {
  delete(ref: StorageRef): Promise<void>;
};

/** True when the storage implements the optional `delete(ref)`. */
export function hasDelete(storage: ResizeStorage): storage is DeletableStorage {
  return typeof storage.delete === 'function';
}

/**
 * The text two refs compare by: the ref's stored form (`locatorJson`), without a top-level
 * `namespace` (a placement hint, not part of which object it names), as canonical JSON. Throws
 * when the ref has no JSON form or cannot be encoded.
 */
function refText(ref: StorageRef): string {
  const json = locatorJson(ref);
  if (json === undefined) {
    throw new TypeError('the storage ref has no JSON form');
  }
  const plain =
    json !== null && typeof json === 'object' && !Array.isArray(json);
  return canonicalJson({
    ref: plain ? { ...json, namespace: undefined } : json,
  });
}

/** The text two refs compare by, or `undefined` when it cannot be made (kept on doubt). */
export function refKey(ref: StorageRef): string | undefined {
  try {
    return refText(ref);
  } catch {
    return undefined;
  }
}

/** Refs for a log line. */
function describeRefs(refs: readonly StorageRef[]): string {
  return refs.map((ref) => describeRef({ storageRef: ref })).join(', ');
}

/**
 * Each distinct ref (by `refKey`; one that cannot be encoded counts as its own) deleted in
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
  detached?: AbortSignal; // the run's stop deadline (`processTask` passes it); no delete starts once it aborted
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
    let named: Set<string>;
    try {
      named = referencedFiles(fresh);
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
  const { deleted, failed } = await deleteRefs(
    storage,
    toDelete,
    args.detached,
  );
  for (const { ref, error } of failed) {
    logNeverThrow(
      logger,
      `${who}: could not delete the preview file ${describeRef({ storageRef: ref })} of media ${mediaId}; it stays in storage`,
      error,
      'warn',
    );
  }
  if (args.detached?.aborted) {
    // The refs deleteRefs did not try once the deadline passed, each file once: compared by
    // `refKey`, or as itself when it cannot be encoded, as deleteRefs tells duplicates apart.
    const tried = new Set<unknown>(
      [...deleted, ...failed.map(({ ref }) => ref)].map(
        (ref) => refKey(ref) ?? ref,
      ),
    );
    const kept = toDelete.filter((ref) => {
      const key = refKey(ref) ?? ref;
      if (tried.has(key)) {
        return false;
      }
      tried.add(key);
      return true;
    });
    if (kept.length > 0) {
      logNeverThrow(
        logger,
        `${who}: the task of media ${mediaId} was detached at the stop deadline; ${kept.length} file(s) are not deleted: storage refs ${describeRefs(kept)}`,
        undefined,
        'warn',
      );
    }
  }
  return failed.map(({ ref }) => ref);
}

export function requireCleanupStore(
  media: MediaStore,
): asserts media is MediaStore &
  Required<Pick<MediaStore, 'pendingCleanup' | 'acknowledgeCleanup'>> {
  if (
    typeof media.pendingCleanup !== 'function' ||
    typeof media.acknowledgeCleanup !== 'function'
  ) {
    throw new ResizeSetupError(
      'resize: the media store does not support persistent cleanup',
      { code: 'RESIZE_MEDIA_COMMIT_MISSING' },
    );
  }
}

/** Retryable, persistent cleanup. A failed delete remains queued; overlapping drains are idempotent. */
export async function drainDeferredCleanup(args: {
  media: MediaStore;
  storage: ResizeStorage;
  resizer: string;
  mediaId: string;
  /** Internal scope for revocation. Ordinary maintenance drains all pipelines. */
  pipeline?: string;
  now?: Date;
  limit?: number;
}): Promise<{
  deleted: StorageRef[];
  failed: { ref: StorageRef; error: unknown }[];
}> {
  if (!hasDelete(args.storage)) {
    throw new ResizeSetupError(
      'resize: draining cleanup needs storage.delete(ref)',
      { code: 'RESIZE_STORAGE_DELETE_MISSING', retryable: false },
    );
  }
  requireCleanupStore(args.media);
  const limit = args.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new ResizeSetupError(
      'resize drainCleanup: limit must be an integer of 1 or more',
      { retryable: false },
    );
  }
  const due = (
    await args.media.pendingCleanup(
      args.mediaId,
      args.resizer,
      args.now ?? cleanupNow(),
      limit,
    )
  )
    .slice(0, limit)
    .filter(
      (entry) =>
        args.pipeline === undefined ||
        (entry.pipeline ?? 'default') === args.pipeline,
    );
  if (due.length === 0) {
    return { deleted: [], failed: [] };
  }
  const fresh = await args.media.loadMedia(args.mediaId);
  const named = referencedFiles(fresh);
  const candidates = due.filter((entry) => {
    const key = refKey(entry.ref);
    return key !== undefined && !named.has(key);
  });
  const result = await deleteRefs(
    args.storage,
    candidates.map((entry) => entry.ref),
  );
  const deleted = new Set(result.deleted.map(refKey));
  await args.media.acknowledgeCleanup(
    args.mediaId,
    candidates
      .filter((entry) => deleted.has(refKey(entry.ref)))
      .map((entry) => entry.id),
  );
  return result;
}

// Include the original and every resizer and pipeline. An unreadable reference must stop
// deletion. The caller chooses whether to log and keep the files or propagate the error.
function referencedFiles(media: MediaLike | null): Set<string> {
  const named = new Set<string>();
  for (const ref of [
    media?.original?.storageRef,
    ...(media?.previews ?? []).map((row) => row?.storageRef),
  ]) {
    if (ref != null) {
      named.add(refText(ref));
    }
  }
  return named;
}
