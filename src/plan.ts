// The pure plan: which exact size each missing preview gets, which variants share one render, the
// box a decoder renders and how many frames it decodes. Today's size rules made explicit, as plain
// values: no Sharp, no port, no I/O. The Processor turns the plan into pixels.
import type { DecodeBox, SourceInfo } from './contracts/decoder.ts';
import type { Pipeline } from './contracts/pipeline.ts';
import { getPreviewIdentity } from './images.ts';
import type {
  PreviewScope,
  ProfileGeometry,
  ProfileVariant,
  ResizeConfig,
  ResizeLimits,
} from './types.d.ts';

/** The settings the plan reads, taken once from the config and the pipeline. */
export interface PlanRules {
  scope: PreviewScope;
  sharpen: ResizeConfig['encode']['sharpen'];
  /** config.animated, and the pipeline has neither beforeSteps nor steps. */
  animate: boolean;
  /** What the engine writes with every frame; any other format is rendered from the first frame. */
  animatedFormats: readonly string[];
  limits: ResizeLimits;
}

/** One exact output geometry; variants with one key share one render. */
export interface SizePlan {
  /** The geometry, e.g. '620x413:fill:s'. */
  key: string;
  /** Exact output size of one frame, integers ≥ 1. */
  width: number;
  height: number;
  /** fill: the aspect ratio is kept (or the size is exact); cover: centre crop. */
  mode: 'fill' | 'cover';
  sharpen: boolean;
  animated: boolean;
  /** Independently bounded for this geometry; unrelated requested sizes cannot shorten it. */
  frames?: number;
}

export interface CompiledVariant extends ProfileVariant {
  sizeKey: string;
  profileStamp: string;
  recipe: string;
}

export interface VariantPlan {
  variant: CompiledVariant;
  identity: string;
  size: SizePlan;
}

type Geometry = Omit<SizePlan, 'key' | 'animated' | 'frames'>;

export function planRules(
  config: ResizeConfig,
  scope: PreviewScope,
  pipeline: Pipeline,
  animatedFormats: readonly string[],
): PlanRules {
  const hasSteps = (pipeline.steps ?? []).length > 0;
  const hasBeforeSteps = (pipeline.beforeSteps ?? []).length > 0;
  const { sharpen } = config.encode;
  return {
    scope: { resizer: scope.resizer, pipeline: scope.pipeline },
    sharpen: sharpen && { ...sharpen },
    animate: config.animated && !hasBeforeSteps && !hasSteps,
    animatedFormats,
    limits: config.limits,
  };
}

const side = (n: number): number => Math.max(1, Math.round(n));

/** Explicit profile geometry, independent of pipeline steps. */
function profileGeometry(
  info: SourceInfo,
  g: ProfileGeometry,
  rules: PlanRules,
): Geometry {
  const { width: w, height: h } = info;
  const cap = rules.limits.resultDimension;
  const sharpen = rules.sharpen !== false && rules.sharpen[g.mode];
  const upscale = g.upscale === true;
  if (g.mode === 'cover') {
    let width = Math.min(g.width, cap);
    let height = Math.min(g.height, cap);
    const scale = upscale ? 1 : Math.min(1, w / width, h / height);
    width = side(width * scale);
    height = side(height * scale);
    return {
      width,
      height,
      mode: 'cover',
      sharpen: sharpen && (width !== w || height !== h),
    };
  }
  const scale = Math.min(
    Math.min(g.width ?? cap, cap) / w,
    Math.min(g.height ?? cap, cap) / h,
    upscale ? Infinity : 1,
  );
  return {
    width: side(w * scale),
    height: side(h * scale),
    mode: 'fill',
    sharpen: sharpen && scale !== 1,
  };
}

const geometryKey = (g: Geometry): string =>
  `${g.width}x${g.height}:${g.mode}:${g.sharpen ? 's' : ''}`;

/**
 * The size plan of every request, in request order. Requests with one geometry share one
 * SizePlan; it is animated when animation is on, the source is animated and one of its variants
 * has an animated format.
 */
export function planVariants(
  info: SourceInfo,
  requests: readonly CompiledVariant[],
  rules: PlanRules,
): VariantPlan[] {
  // All variants refer to the same SizePlan for a geometry. The first animated
  // format upgrades that shared plan even when a still format was requested first.
  // Within a memory limit the two are apart: a still does not hold the frames.
  const sizes = new Map<string, SizePlan>();
  return requests.map((variant) => {
    const geometry = profileGeometry(info, variant.geometry, rules);
    const animated =
      rules.animate &&
      info.animated &&
      rules.animatedFormats.includes(variant.format);
    const apart = animated && rules.limits.previewMemoryBytes !== undefined;
    const key = `${geometryKey(geometry)}${apart ? ':frames' : ''}`;
    let size = sizes.get(key);
    if (!size) {
      size = { ...geometry, key, animated: false };
      sizes.set(key, size);
    }
    if (animated && !size.animated) {
      size.animated = true;
      size.frames = framesForSize(info, size, rules.limits);
    }
    return {
      variant,
      identity: getPreviewIdentity(
        rules.scope,
        variant.sizeKey,
        variant.format,
      ),
      size,
    };
  });
}

/**
 * The plans with every size's variants next to each other, sizes in the order they first appear
 * and variants in request order within a size. Rendered in this order, a size's pixels are
 * released before a pool of `concurrency` variants starts a size beyond it, so at most
 * `concurrency` sizes are held at once.
 */
export function groupBySize(plans: readonly VariantPlan[]): VariantPlan[] {
  const bySize = new Map<string, VariantPlan[]>();
  for (const plan of plans) {
    const group = bySize.get(plan.size.key);
    if (group === undefined) {
      bySize.set(plan.size.key, [plan]);
    } else {
      group.push(plan);
    }
  }
  return [...bySize.values()].flat();
}

/**
 * The box a decoder renders: the source scaled by the largest factor any plan needs. With
 * `atLeastOwnSize` (beforeSteps see the whole source) it is at least the source's own size; a
 * raster box never exceeds the source, a vector box may, up to `pixelBudget`. The plans of a whole
 * pipeline can need more than the budget, and must not take the smaller outputs down with them.
 */
export function decodeBox(
  info: SourceInfo,
  plans: readonly VariantPlan[],
  opts: { atLeastOwnSize: boolean; pixelBudget?: number },
): DecodeBox {
  const { width: w, height: h } = info;
  // With no plan (the Processor never asks) the scale stays 0 and the box is the smallest, 1×1.
  let scale = 0;
  for (const { size } of plans) {
    scale = Math.max(scale, size.width / w, size.height / h);
  }
  if (opts.atLeastOwnSize) {
    scale = Math.max(scale, 1);
  }
  if (!info.vector) {
    scale = Math.min(scale, 1);
  }
  // The epsilon keeps a float product such as 6000 × 0.3 at 1800, not 1801.
  const boxSide = (n: number) => Math.max(1, Math.ceil(n * scale - 1e-6));
  const box = { width: boxSide(w), height: boxSide(h) };
  const { pixelBudget = Number.POSITIVE_INFINITY } = opts;
  if (!info.vector || box.width * box.height <= pixelBudget) {
    return box;
  }
  // The source's own size, when that fits, before the scale of a box that just fits the budget.
  const own = { width: Math.ceil(w), height: Math.ceil(h) };
  // The scale at which (w × scale + 1) × (h × scale + 1) is the budget: the box is rounded down,
  // and a decoder that keeps the proportions may round each side up.
  const area = w * h;
  const sum = w + h;
  scale =
    (Math.sqrt(sum ** 2 + 4 * area * (pixelBudget - 1)) - sum) / (2 * area);
  if (scale < 1 && own.width * own.height <= pixelBudget) {
    return own;
  }
  const cappedSide = (n: number) => Math.max(1, Math.floor(n * scale));
  return { width: cappedSide(w), height: cappedSide(h) };
}

/**
 * Frames to decode: 1 unless a plan is animated; then the source's own count, up to
 * limits.animationFrames and to what fits the pixel budget of that output. Decode the maximum
 * of these independent counts, then renderSize clips each output stack and its timing.
 */
export function framesToDecode(plans: readonly VariantPlan[]): number {
  return plans.reduce((max, { size }) => Math.max(max, size.frames ?? 1), 1);
}

/** Raw pixels are 8-bit, with alpha at most. */
export const RAW_PIXEL_BYTES = 4;

/**
 * The bytes of raw pixels one preview holds at its peak, known before anything is decoded: its
 * frames at the size of the decode and at its own. Each variantStep holds an input and a result
 * besides the sized raster.
 */
export function previewMemory(
  { size }: VariantPlan,
  decoded: DecodeBox,
  hasSteps: boolean,
): number {
  // A preview of the decoded size is made from the decoded pixels (see renderSize).
  const shared =
    size.width === decoded.width &&
    size.height === decoded.height &&
    !size.sharpen;
  const copies = (shared ? 0 : 1) + (hasSteps ? 2 : 0);
  return (
    RAW_PIXEL_BYTES *
    (size.frames ?? 1) *
    (decoded.width * decoded.height + size.width * size.height * copies)
  );
}

/** Each output is stable regardless of the other sizes requested in the same task. */
function framesForSize(
  info: SourceInfo,
  size: SizePlan,
  limits: ResizeLimits,
): number {
  const framePixels = Math.max(
    size.width * size.height,
    info.width * info.height,
  );
  const budget = Math.min(limits.sourcePixels, limits.inputPixels);
  return Math.max(
    1,
    Math.min(
      info.pages ?? 1,
      limits.animationFrames,
      Math.floor(budget / framePixels),
    ),
  );
}
