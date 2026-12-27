import type { PictureUrls, ProfileRead } from './types.d.ts';

// A hand-built entry can hold anything, and JSON turns NaN into a null a client would render.
const isSide = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

export function formatPictureUrls(
  view: readonly ProfileRead[],
  opts: { id?: string; mediaType?: string } = {},
): PictureUrls {
  // Group in Maps so caller-provided keys never resolve inherited properties.
  const sizes = new Map<
    string,
    Map<string, NonNullable<NonNullable<PictureUrls['sizes'][string]>[string]>>
  >();
  for (const entry of view) {
    if (entry.status !== 'ready' && entry.status !== 'stale') {
      continue;
    }
    let byFormat = sizes.get(entry.profile);
    if (!byFormat) {
      byFormat = new Map();
      sizes.set(entry.profile, byFormat);
    }
    const { width, height } = entry;
    byFormat.set(entry.format, {
      url: entry.url,
      contentType: entry.contentType,
      ...(isSide(width) && isSide(height) ? { width, height } : {}),
    });
  }
  const out: PictureUrls = {
    // fromEntries creates own data properties, including for '__proto__', while
    // preserving the public DTO's ordinary object shape and JSON serialization.
    sizes: Object.fromEntries(
      Array.from(sizes, ([sizeKey, byFormat]) => [
        sizeKey,
        Object.fromEntries(byFormat),
      ]),
    ),
  };
  if (opts.mediaType !== undefined) {
    out.mediaType = opts.mediaType;
  }
  if (opts.id !== undefined) {
    out.id = opts.id;
  }
  return out;
}
