// The signatures a stored preview row records: `origin` (the original it was made from) and
// `encodeSig` (the encode settings and pipeline version it was made with). Rows keep them, so a
// later check can tell whether a preview still matches its original and the current settings. The
// recipes are versioned: 0.6 deliberately makes older renderings stale with geometry/frame policy
// markers. Ordering object keys recursively is part of the recipe too.
import { createHash } from 'node:crypto';
import type { ProfileGeometry, ResizeConfig, StorageRef } from './types.d.ts';

/**
 * The locator's JSON form, under the `storageRef` key the origin recipe serializes it under
 * (`toJSON('storageRef')` included), so it is what the database stores and what every origin signs.
 * `undefined` when it has none. Throws what `JSON.stringify` throws: a circular locator, a BigInt, a
 * getter that throws.
 */
export function locatorJson(ref: StorageRef): StorageRef | undefined {
  const json = JSON.stringify({ storageRef: ref });
  return (JSON.parse(json) as { storageRef?: StorageRef }).storageRef;
}

// The formats whose rows sign `config.animated`, `limits.animationFrames` and the pixel budget. A
// deliberate frozen copy of what `SharpEngine.animatedFormats` holds, not an import of it: this list
// is part of the recipe. Profiles can also opt in a custom engine's animated output without
// changing the recipes of that format's still outputs or of the built-in engine.
const ANIMATED_FORMATS: readonly string[] = Object.freeze(['gif', 'webp']);

/** The first 16 hex digits of the SHA-256 of `text`. */
export function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * JSON with object keys sorted at every depth and `undefined` values dropped, so two equal
 * values always give one string whatever their key order. The value goes through JSON first, so
 * it is signed by its JSON form.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(
    JSON.parse(JSON.stringify(value)),
    (_, item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return item;
      }
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]]),
      );
    },
  );
}

/** The original a preview was made from: its storage ref and the dimensions the media holds. */
export function previewOrigin(
  storageRef: StorageRef,
  dims: { width: number; height: number },
  sourceRevision?: string,
): string {
  return shortHash(
    canonicalJson({
      storageRef,
      width: dims.width,
      height: dims.height,
      sourceRevision,
    }),
  );
}

interface SignatureInput {
  format: string;
  mode: ProfileGeometry['mode'];
  version?: string;
  animated?: boolean;
}

/**
 * The settings a preview of `row.format` was encoded with. Each input is signed only for the rows
 * it changes: the flatten background for flattened formats, the sharpen
 * flag of the profile's own geometry mode,
 * and, for animated formats, `animated` with `limits.animationFrames` and the pixel budget
 * `min(limits.sourcePixels, limits.inputPixels)`, which also caps the frames rendered. An input
 * that does not apply is signed as null, never left out.
 */
export function encodeSignature(
  config: ResizeConfig,
  row: SignatureInput,
  codec = config.encode.formats[row.format] ?? {},
): string {
  const { format, mode, version } = row;
  // The flag that decides whether this row is sharpened: `sharpen: false` sharpens no row.
  const { sharpen } = config.encode;
  return shortHash(
    canonicalJson({
      format,
      geometryPolicy: 'step-independent-v1',
      encode: codec,
      sharpen: sharpen !== false && sharpen[mode],
      flatten: config.encode.flatten.formats.includes(format)
        ? config.encode.flatten.background
        : null,
      resultDimension: config.limits.resultDimension,
      animated:
        ANIMATED_FORMATS.includes(format) || row.animated
          ? {
              animated: config.animated,
              // 0.6 budgets frames per output. An older row may be a still
              // solely because a larger sibling shared the decode.
              ...(config.animated ? { framePolicy: 'per-size' } : {}),
              animationFrames: config.limits.animationFrames,
              // The budget that also caps the frames rendered, at the larger of the source's and
              // the preview's size (framesToDecode in src/plan.ts).
              pixelBudget: Math.min(
                config.limits.sourcePixels,
                config.limits.inputPixels,
              ),
            }
          : null,
      version: version ?? null,
    }),
  );
}

/** Every setting but the encoder's quality, for `profileStamp`, which every recipe signs. */
export function qualityIndependentSignature(
  config: ResizeConfig,
  row: SignatureInput,
): string {
  const { quality: _quality, ...codec } =
    config.encode.formats[row.format] ?? {};
  return encodeSignature(config, row, codec);
}
