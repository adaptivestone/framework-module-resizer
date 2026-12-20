// The pure plan: which exact size each missing preview gets, which variants share one render, the
// box a decoder renders and how many frames it decodes. Today's size rules made explicit, as plain
// values: no Sharp, no port, no I/O. The Processor turns the plan into pixels.
import type { DecodeBox, SourceInfo } from './contracts/decoder.ts';
import type { Pipeline } from './contracts/pipeline.ts';
import { ResizeSetupError } from './errors.ts';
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
  resultDimension: number;
  sharpen: { cover: boolean; fit: boolean } | false;
  /** config.animated, and the pipeline has neither beforeSteps nor steps. */
  animate: boolean;
  /** What the engine writes with every frame; any other format is rendered from the first frame. */
  animatedFormats: readonly string[];
  limits: ResizeLimits;
}

/** One exact output geometry; variants with one key share one render. */
export interface SizePlan {
  /** The geometry, e.g. '620x413:fill:s:'. */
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

export interface VariantPlan {
  variant: ProfileVariant;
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
    resultDimension: config.limits.resultDimension,
    sharpen: sharpen ? { cover: sharpen.cover, fit: sharpen.fit } : false,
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
  const cap = rules.resultDimension;
  const sharpen =
    rules.sharpen !== false &&
    (g.mode === 'inside' ? rules.sharpen.fit : rules.sharpen.cover);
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
    g.mode === 'height' ? g.height / h : g.width / w,
    g.mode === 'inside' ? g.height / h : Infinity,
    cap / w,
    cap / h,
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
  requests: readonly ProfileVariant[],
  rules: PlanRules,
): VariantPlan[] {
  const geometries = requests.map(({ geometry }) => {
    if (!geometry) {
      throw new ResizeSetupError('resize: a compiled profile is required', {
        code: 'RESIZE_SIZE_INVALID',
        retryable: false,
      });
    }
    return profileGeometry(info, geometry, rules);
  });
  const animatedKeys = new Set<string>();
  if (rules.animate && info.animated) {
    requests.forEach((v, i) => {
      if (rules.animatedFormats.includes(v.format)) {
        animatedKeys.add(geometryKey(geometries[i]));
      }
    });
  }
  const sizes = new Map<string, SizePlan>();
  return requests.map((variant, i) => {
    const g = geometries[i];
    const gKey = geometryKey(g);
    let size = sizes.get(gKey);
    if (size === undefined) {
      const animated = animatedKeys.has(gKey);
      size = { ...g, key: `${gKey}:${animated ? 'a' : ''}`, animated };
      if (animated) {
        size.frames = framesForSize(info, size, rules.limits);
      }
      sizes.set(gKey, size);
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
 * raster box never exceeds the source, a vector box may.
 */
export function decodeBox(
  info: SourceInfo,
  plans: readonly VariantPlan[],
  opts: { atLeastOwnSize: boolean },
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
  return { width: boxSide(w), height: boxSide(h) };
}

/**
 * Frames to decode: 1 unless a plan is animated; then the source's own count, up to
 * limits.animationFrames and to what fits the pixel budget of that output. Decode the maximum
 * of these independent counts, then renderSize clips each output stack and its timing.
 */
export function framesToDecode(
  info: SourceInfo,
  plans: readonly VariantPlan[],
  limits: ResizeLimits,
): number {
  let frames = 1;
  for (const { size } of plans) {
    if (size.animated) {
      frames = Math.max(frames, framesForSize(info, size, limits));
    }
  }
  return frames;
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
