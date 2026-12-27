// The host owns the media document; every render publishes through one revision-fenced command.
import type {
  DeferredDelete,
  MediaLike,
  Preview,
  PreviewScope,
} from '../types.d.ts';

/** A complete stored snapshot for rendering. An empty previews array means no previews exist. */
export type LoadedMedia = MediaLike & { previews: Preview[] };

export interface MediaWriteExpectation {
  scope: PreviewScope;
  sourceRevision: string;
  resizerGeneration: number;
  pipelineGeneration: number;
  previews: Array<Pick<Preview, 'identity' | 'origin' | 'encodeSig'>>;
}

export interface MediaCommit {
  mediaId: string;
  expected: MediaWriteExpectation;
  rows: Preview[];
  backfillDims?: { width: number; height: number };
  /** Persist removed-file retirement in the same atomic write as the row replacement. */
  cleanup?: { notBefore: Date };
}

export interface MediaCommitResult {
  status: 'committed' | 'superseded' | 'gone';
  stored: Preview[];
  removed: Preview[];
}

export interface MediaInvalidation {
  mediaId: string;
  resizer: string;
  pipeline?: string;
  cleanup?: { notBefore: Date };
  /** Expedite previously retired URLs of this scope as well as its current rows. */
  revoke?: boolean;
}

export interface MediaInvalidationResult {
  status: 'committed' | 'gone';
  removed: Preview[];
  generations: Record<string, number>;
}

export abstract class MediaStore {
  /** Return null only for a missing document; otherwise include the complete previews array. */
  abstract loadMedia(mediaId: string): Promise<LoadedMedia | null>;

  /**
   * Atomically check source revision, Resizer/pipeline generations and observed signature pairs,
   * then replace the input identities and backfill missing original dimensions. A conflict changes
   * nothing. A committed result contains every distinct input identity (first duplicate wins),
   * and the rows removed from the same write's pre-image. Superseded/gone return empty arrays.
   * Persist the revision and rendering fields unchanged; all row identities must be non-empty.
   */
  abstract commit(args: MediaCommit): Promise<MediaCommitResult>;

  /** Increment the scope generation and remove its rows atomically, even when no row exists. */
  abstract invalidatePreviews(
    args: MediaInvalidation,
  ): Promise<MediaInvalidationResult>;

  /** Persistent retirement, scoped to a media. Acknowledge successful deletes only. */
  pendingCleanup?(
    mediaId: string,
    resizer: string,
    now: Date,
    limit: number,
  ): Promise<DeferredDelete[]>;
  acknowledgeCleanup?(mediaId: string, ids: string[]): Promise<void>;

  /** Verify both the persistence schema and revision support before rendering. */
  verify?(): void | Promise<void>;
}
