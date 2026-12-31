// SVG originals. The markup is untrusted: librsvg reads it inside one native call that nothing can
// interrupt, and some markup crashes it. So it is measured and drawn in a separate process, killed at
// `limits.processingTimeoutSeconds`. The abort signal stops a drawing too. Only the PNG which that
// process returns is decoded here.
import sharp from 'sharp';
import type {
  DecodeBox,
  Raster,
  RenderOptions,
  SourceInfo,
} from '../contracts/decoder.ts';
import { rawOutput } from '../engines/sharpRaster.ts';
import { ResizeMediaError } from '../errors.ts';
import { sharpDecodeError } from '../helpers/sharpError.ts';
import { svgRasterSize } from '../helpers/svgDimensions.ts';
import { measureSvg, rasterizeSvg } from '../helpers/svgRaster.ts';
import type { ResizeLimits } from '../types.d.ts';

/**
 * The size of the drawing for `box`: never below the natural one, in whole pixels when it is
 * enlarged. A drawing without a pixel on a side is refused.
 */
export function svgDrawingSize(
  box: DecodeBox,
  source: { width: number; height: number },
  limits: ResizeLimits,
): { width: number; height: number; density: number } {
  const size = svgRasterSize(source.width, source.height, {
    pixelBudget: Math.min(limits.sourcePixels, limits.inputPixels),
    largestScale: Math.max(
      box.width / source.width,
      box.height / source.height,
    ),
  });
  if (size === undefined) {
    throw new ResizeMediaError(
      'resize: SVG dimensions cannot be rasterized within the renderer limits',
      { code: 'RESIZE_SVG_DIMENSIONS_UNSUPPORTED', retryable: false },
    );
  }
  return size;
}

/** Measures an SVG from its header, without drawing it. */
export async function inspectSvg(
  bytes: Buffer,
  limits: ResizeLimits,
): Promise<SourceInfo> {
  const { width, height, natural } = await measureSvg(bytes, {
    limitInputPixels: limits.inputPixels,
    timeoutMs: limits.processingTimeoutSeconds * 1000,
  }).catch((err) => {
    throw sharpDecodeError(err, { inputPixels: limits.inputPixels });
  });
  if (width * height > limits.sourcePixels) {
    throw new ResizeMediaError(
      `resize: SVG ${width}x${height} exceeds limits.sourcePixels (${limits.sourcePixels})`,
      { code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
    );
  }
  svgDrawingSize(natural, natural, limits);
  return {
    format: 'svg',
    contentType: 'image/svg+xml',
    width: natural.width,
    height: natural.height,
    vector: true,
  };
}

export async function renderSvg(
  bytes: Buffer,
  box: DecodeBox,
  { limits, source, signal }: RenderOptions,
): Promise<Raster> {
  // No media id: the caller adds it.
  const png = await rasterizeSvg(bytes, {
    ...svgDrawingSize(box, source, limits),
    limitInputPixels: limits.inputPixels,
    timeoutMs: limits.processingTimeoutSeconds * 1000,
    signal,
  });
  // Decoding the PNG in-process is safe: the markup was rendered in the child.
  const { raster } = await rawOutput(
    sharp(png, { limitInputPixels: limits.inputPixels })
      .toColorspace('srgb')
      .timeout({ seconds: limits.processingTimeoutSeconds }),
  );
  return raster;
}
