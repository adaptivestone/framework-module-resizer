import type { MissingPreview } from '../types.d.ts';

function normalizeVariant({
  profile,
  sizeKey,
  format,
  recipe,
  sourceRevision,
  generation,
}: MissingPreview): MissingPreview {
  return { profile, sizeKey, format, recipe, sourceRevision, generation };
}

/** Deduplicate and sort complete requests so permutations share a single task. */
export function canonicalizeVariants(
  variants: readonly MissingPreview[],
): MissingPreview[] {
  const byKey = new Map<string, MissingPreview>();
  for (const variant of variants) {
    const normalized = normalizeVariant(variant);
    const key = JSON.stringify(normalized);
    if (!byKey.has(key)) {
      byKey.set(key, normalized);
    }
  }
  return (
    [...byKey.entries()]
      // Do not use localeCompare: durable identity ordering must be independent of
      // the host process locale.
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, variant]) => variant)
  );
}
