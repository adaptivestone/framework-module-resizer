// Named pipeline types: the per-media-type pixel work. Both kinds of step work on raw pixels (a
// `Raster`), so host code never depends on the image engine: a step may use any library, or none.
import type { MediaLike, ProfileVariant } from '../types.d.ts';
import type { Raster, SourceInfo } from './decoder.ts';

/**
 * Runs once per task on the decoded first frame (upright, 8-bit sRGB) and resolves with one
 * frame. `scale` is the width of the raster the step receives divided by `source.width`: multiply
 * coordinates stored in the source's units by it. `rasterToSharp` / `sharpToRaster` wrap a step
 * written with Sharp, whatever the engine: `async (r) => sharpToRaster(rasterToSharp(r).blur(5))`.
 */
export type BeforeStep = (
  raster: Raster,
  meta: {
    media: MediaLike;
    source: SourceInfo;
    scale: number;
    ctx: Record<string, unknown>;
    /**
     * Aborts when the worker stops; never on a task timeout or a lost lease. Undefined in
     * inline generation and under push delivery.
     */
    signal?: AbortSignal;
  },
) => Raster | Promise<Raster>;

/**
 * Runs once per variant, after the resize and before the encode, on one frame of that size's pixels
 * (upright, 8-bit sRGB), and resolves with one frame. The raster is the step's own copy, so it may
 * write to it. `variant` carries the compiled profile's name, geometry, format and recipe.
 * `rasterToSharp` / `sharpToRaster` wrap a step
 * written with Sharp, whatever the engine: `async (r) => sharpToRaster(rasterToSharp(r).blur(5))`,
 * and `rasterToSharp` puts `limits.processingTimeoutSeconds` on a chain from this raster or one made
 * from it through `sharpToRaster` (the chain's own `.timeout()` replaces it, and a raster read back
 * from a `.clone()` has none). Other host code in a step is unbounded, and can hold up other tasks.
 */
export type VariantStep = (
  raster: Raster,
  meta: {
    variant: ProfileVariant;
    media: MediaLike;
    source: SourceInfo;
    ctx: Record<string, unknown>;
    /**
     * Aborts when the worker stops; never on a task timeout or a lost lease. Undefined in
     * inline generation and under push delivery.
     */
    signal?: AbortSignal;
  },
) => Raster | Promise<Raster>;

export interface Pipeline {
  /** Runs per output format, after resizing and before encoding. */
  steps?: VariantStep[];
  beforeSteps?: BeforeStep[]; // run once on the decoded source, before any resize
  /**
   * Part of each preview's encodeSig: bump it when a step's output changes, and stored previews of
   * this pipeline are replaced by the next ensure or readAndQueue.
   */
  version?: string;
  /** False overrides the profile's opt-in for stale previews after quality-only changes. */
  serveStale?: boolean;
}
