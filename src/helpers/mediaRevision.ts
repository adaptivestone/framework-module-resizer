import type { MediaWriteExpectation } from '../contracts/media.ts';
import { ResizeMediaError } from '../errors.ts';
import type { MediaLike, PreviewScope } from '../types.d.ts';

/** Mongo-safe keys: names may contain dots, dollars or arbitrary Unicode. */
export function generationKeys(scope: PreviewScope): {
  resizer: string;
  pipeline: string;
} {
  const key = (parts: string[]) =>
    Buffer.from(JSON.stringify(parts)).toString('hex');
  return {
    resizer: key([scope.resizer]),
    pipeline: key([scope.resizer, scope.pipeline]),
  };
}

export function generationOf(
  media: Pick<MediaLike, 'resizeGenerations'>,
  scope: PreviewScope,
): string {
  const keys = generationKeys(scope);
  return `${media.resizeGenerations?.[keys.resizer] ?? 0}:${media.resizeGenerations?.[keys.pipeline] ?? 0}`;
}

/** Capture before downloading bytes; never keep live preview rows as the write fence. */
export function writeExpectation(
  media: MediaLike,
  scope: PreviewScope,
): MediaWriteExpectation {
  const keys = generationKeys(scope);
  const sourceRevision = media.original?.sourceRevision;
  if (typeof sourceRevision !== 'string' || sourceRevision.length === 0) {
    throw new ResizeMediaError(
      'resize: media original is missing sourceRevision',
      { code: 'RESIZE_MEDIA_REVISION_MISSING', retryable: false },
    );
  }
  return {
    scope: { ...scope },
    sourceRevision,
    resizerGeneration: media.resizeGenerations?.[keys.resizer] ?? 0,
    pipelineGeneration: media.resizeGenerations?.[keys.pipeline] ?? 0,
    previews: (media.previews ?? []).flatMap((row) => {
      try {
        return row == null
          ? []
          : [
              {
                identity: row.identity,
                origin: row.origin,
                encodeSig: row.encodeSig,
              },
            ];
      } catch {
        // An unreadable unrelated row must not fail a render. A matching stored row still fences the commit.
        return [];
      }
    }),
  };
}
