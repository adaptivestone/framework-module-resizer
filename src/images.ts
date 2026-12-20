// Pure identity, catalog + dimension helpers. ONE identity, built one way, used everywhere
// (read map, task dedup, one stored row per identity), and the one implementation of which stored
// rows count and which formats have encoder settings. No external deps.
import { ResizeMediaError } from './errors.ts';

export { canonicalizeVariants } from './helpers/variants.ts';

import type {
  MediaLike,
  Preview,
  PreviewFormat,
  PreviewScope,
} from './types.d.ts';

/**
 * The media id, by the precedence `media.id ?? String(media._id)`. THROWS a named error
 * when neither is present — a media with no id cannot be identified, enqueued, or persisted, and
 * Never turn a missing id into the literal string 'undefined' for a lock or task.
 */
export function requireMediaId(media: MediaLike): string {
  const id = media.id ?? (media._id != null ? String(media._id) : undefined);
  if (!id) {
    throw new ResizeMediaError(
      'resize: media has neither `id` nor `_id` — cannot identify the media document',
      { code: 'RESIZE_MEDIA_NO_ID', retryable: false },
    );
  }
  return id;
}

/**
 * The one test for "this media is on the module": it holds a storage locator. A hydrated Mongoose
 * document reads a never-set `original` as an empty object, so `if (doc.original)` is always true
 * there. A projection without the module's fields reads false too, so load `resizeMediaPaths` first.
 */
export function hasOriginal(
  media: { original?: { storageRef?: unknown } | null } | null | undefined,
): boolean {
  return media?.original?.storageRef != null;
}

/** Scope of rows stored before previews recorded their resizer and pipeline. */
export const DEFAULT_SCOPE: PreviewScope = Object.freeze({
  resizer: 'default',
  pipeline: 'default',
});

/** The scope a stored preview belongs to. */
export function previewScope(preview: {
  resizer?: string;
  pipeline?: string;
}): PreviewScope {
  return {
    resizer: preview.resizer ?? 'default',
    pipeline: preview.pipeline ?? 'default',
  };
}

/**
 * The one lookup and storage identity, used everywhere: which Resizer and pipeline rendered which
 * profile and format (`resizer:pipeline:@profile:format`). Scope names are
 * URI-encoded, so a ':' inside a name cannot shift the fields.
 */
export function getPreviewIdentity(
  scope: PreviewScope,
  sizeKey: string,
  format: PreviewFormat,
): string {
  return `${encodeURIComponent(scope.resizer)}:${encodeURIComponent(scope.pipeline)}:${sizeKey}:${format}`;
}

// Reads and rendering use the same scope and usability rules. Iterate in storage order
// so the catalog can pick a fresh row without first grouping every version in memory.
export function* storedPreviewRows(
  media: MediaLike,
  scope: PreviewScope,
): Iterable<Preview> {
  if (!Array.isArray(media.previews)) {
    return;
  }
  for (const preview of media.previews) {
    if (!isUsablePreview(preview)) {
      continue;
    }
    const own = previewScope(preview);
    if (own.resizer === scope.resizer && own.pipeline === scope.pipeline) {
      yield preview;
    }
  }
}

/**
 * A row that can be served: it has a storage ref and a raster content type (never SVG). A `null`
 * element (outside the type: MongoDB leaves one after an `$unset` on an array index) is not.
 */
function isUsablePreview(preview: Preview | null | undefined): boolean {
  return Boolean(
    preview != null &&
      typeof preview.sizeKey === 'string' &&
      typeof preview.format === 'string' &&
      preview.storageRef != null &&
      typeof preview.contentType === 'string' &&
      preview.contentType &&
      preview.contentType !== 'image/svg+xml' &&
      preview.format !== 'svg',
  );
}
