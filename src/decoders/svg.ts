// The built-in SVG decoder. SVG markup is untrusted: librsvg renders it inside one native call that
// Sharp's `.timeout()` cannot interrupt, so `render` rasterizes it in a separate process, killed at
// `limits.processingTimeoutSeconds` or when the abort signal fires, and decodes only the PNG it
// returns in-process. `inspect` reads the header without rendering: the natural size, which may be
// fractional, and whether the SVG keeps a pixel on each side within the renderer's limits.
import sharp, { type Metadata } from 'sharp';
import {
  type DecodeBox,
  type Raster,
  type RasterSizing,
  type RenderOptions,
  SourceDecoder,
  type SourceInfo,
} from '../contracts/decoder.ts';
import { ResizeMediaError } from '../errors.ts';
import { sharpDecodeError } from '../helpers/sharpError.ts';
import { svgNaturalSize, svgRasterSize } from '../helpers/svgDimensions.ts';
import { rasterizeSvg } from '../helpers/svgRaster.ts';
import type { ResizeLimits } from '../types.d.ts';

/** The raster size for `box`; a raster without a pixel on a side is refused. */
function rasterSizeFor(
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

export class SvgDecoder extends SourceDecoder implements RasterSizing {
  readonly formats = Object.freeze(['svg'] as const);

  async inspect(bytes: Buffer, limits: ResizeLimits): Promise<SourceInfo> {
    // Damage and the pixel limit become the module's errors; any other Sharp error (bytes it cannot
    // read, the timeout) is rethrown as it is. It runs at Sharp's default level, so its error does
    // not name limits.failOn.
    let meta: Metadata;
    try {
      meta = await sharp(bytes, { limitInputPixels: limits.inputPixels })
        .timeout({ seconds: limits.processingTimeoutSeconds })
        .metadata();
    } catch (err) {
      throw sharpDecodeError(err, { inputPixels: limits.inputPixels });
    }
    if (meta.format !== 'svg') {
      throw new ResizeMediaError(
        `resize: the SVG decoder does not read ${meta.format === undefined ? 'these bytes' : `format '${meta.format}'`}`,
        { code: 'RESIZE_SOURCE_FORMAT_UNSUPPORTED', retryable: false },
      );
    }
    if (meta.width === undefined || meta.height === undefined) {
      throw new ResizeMediaError(
        "resize: source metadata missing width/height (format 'svg') — cannot size safely",
        { code: 'RESIZE_SOURCE_METADATA_MISSING', retryable: false },
      );
    }
    // The pixel count comes first: the natural size below reads the header again (another
    // metadata() call at a higher density, no render).
    if (meta.width * meta.height > limits.sourcePixels) {
      throw new ResizeMediaError(
        `resize: SVG ${meta.width}x${meta.height} exceeds limits.sourcePixels (${limits.sourcePixels})`,
        { code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
      );
    }
    const natural = await svgNaturalSize(
      bytes,
      meta.width,
      meta.height,
      limits.inputPixels,
      limits.processingTimeoutSeconds,
    );
    rasterSizeFor(natural, natural, limits);
    return {
      format: 'svg',
      contentType: 'image/svg+xml',
      width: natural.width,
      height: natural.height,
      vector: true,
    };
  }

  /** Never below the natural size, and rounded up to whole pixels when it is enlarged. */
  rasterSize(
    box: DecodeBox,
    source: SourceInfo,
    limits: ResizeLimits,
  ): DecodeBox {
    const { width, height } = rasterSizeFor(box, source, limits);
    return { width, height };
  }

  override async render(
    bytes: Buffer,
    box: DecodeBox,
    opts: RenderOptions,
  ): Promise<Raster> {
    const { limits, source, signal } = opts;
    // An aborted task starts no process; the error is the one the render itself gives.
    if (signal?.aborted) {
      throw new ResizeMediaError(
        'resize: SVG rendering failed: aborted before it started (the abort signal fired)',
        { code: 'RESIZE_SVG_RENDER_FAILED', cause: signal.reason },
      );
    }
    // No media id: the decoder does not know it, and the caller adds its own context.
    const png = await rasterizeSvg(bytes, {
      ...rasterSizeFor(box, source, limits),
      limitInputPixels: limits.inputPixels,
      timeoutMs: limits.processingTimeoutSeconds * 1000,
      signal,
    });
    // Decoding the PNG in-process is safe: the markup was rendered in the child.
    const { data, info } = await sharp(png, {
      limitInputPixels: limits.inputPixels,
    })
      .toColorspace('srgb')
      .raw({ depth: 'uchar' })
      .timeout({ seconds: limits.processingTimeoutSeconds })
      .toBuffer({ resolveWithObject: true });
    return {
      data,
      info: { width: info.width, height: info.height, channels: info.channels },
    };
  }
}
