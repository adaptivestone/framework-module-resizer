// Reads originals: every image format that the installed Sharp (libvips) reads from a buffer, and SVG
// through svg.ts. A Sharp call cannot be cancelled, so nothing here watches the abort signal:
// `limits.processingTimeoutSeconds` bounds each decode instead. Sharp has no time limit for reading a
// header.
import sharp, { type Metadata } from 'sharp';
import type {
  DecodeBox,
  Raster,
  RenderOptions,
  SourceInfo,
} from '../contracts/decoder.ts';
import { rawOutput } from '../engines/sharpRaster.ts';
import { ResizeMediaError } from '../errors.ts';
import { isAvifBuffer, maybeSvg, webpFrames } from '../helpers/imageFormat.ts';
import { sharpDecodeError } from '../helpers/sharpError.ts';
import type { ResizeLimits } from '../types.d.ts';
import { inspectSvg, renderSvg, svgDrawingSize } from './svg.ts';

/** Sharp's buffer input formats without `raw`, which is no file format; `avif` too beside `heif`. */
function sharpInputFormats(): string[] {
  const formats = Object.values(sharp.format)
    .filter((entry) => entry.input.buffer && entry.id !== 'raw')
    .map((entry) => entry.id);
  // Sharp names an AVIF file `heif`; inspect tells the two apart by the container's brand.
  return formats.includes('heif') ? [...formats, 'avif'] : formats;
}

// To read a header, libvips looks each frame of a WebP up from the first one. The time grows with the
// square of their number: 80,000 frames, a file of 4 MB, take many seconds.
const WEBP_FRAMES = 10_000;

/** The highest loop count and frame time, in milliseconds, that Sharp writes. A file can hold more. */
const TIMING_MAX = 65_535;

export class SharpDecoder {
  readonly formats: readonly string[] = Object.freeze(sharpInputFormats());

  /** Measures the bytes from their header, whatever format they are said to have. */
  async inspect(bytes: Buffer, limits: ResizeLimits): Promise<SourceInfo> {
    if (maybeSvg(bytes)) {
      return inspectSvg(bytes, limits);
    }
    const frames = webpFrames(bytes);
    if (frames > WEBP_FRAMES) {
      throw new ResizeMediaError(
        `resize: a WebP of ${frames} frames is over the limit of ${WEBP_FRAMES}`,
        { code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
      );
    }
    // Damage and the pixel limit become the module's errors; any other Sharp error (bytes it cannot
    // read) is rethrown as it is. It runs at Sharp's default level, whatever
    // limits.failOn says, so its error does not name that setting, and a header that level refuses
    // fails at every limits.failOn, also at 'none'.
    // The first frame only: the input limit applies to one frame, and the header still reports the
    // page count and timing. How many frames are decoded is bounded at render, by the plan.
    let meta: Metadata;
    try {
      meta = await sharp(bytes, {
        limitInputPixels: limits.inputPixels,
      }).metadata();
    } catch (err) {
      throw sharpDecodeError(err, { inputPixels: limits.inputPixels });
    }
    const format =
      meta.format === 'heif' && isAvifBuffer(bytes) ? 'avif' : meta.format;
    if (!this.formats.includes(format)) {
      throw new ResizeMediaError(
        `resize: an original of the format '${format}' cannot be read`,
        { code: 'RESIZE_SOURCE_FORMAT_UNSUPPORTED', retryable: false },
      );
    }
    if (meta.width === undefined || meta.height === undefined) {
      throw new ResizeMediaError(
        `resize: source metadata missing width/height (format '${format}') — cannot size safely`,
        { code: 'RESIZE_SOURCE_METADATA_MISSING', retryable: false },
      );
    }
    const orientation = meta.orientation ?? 1;
    // EXIF orientations 5–8 turn the image by 90°: the display size swaps the sides.
    const [width, height] =
      orientation >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
    const pages = meta.pages ?? 1;
    return {
      format,
      contentType: `image/${format}`,
      width,
      height,
      pages,
      // Sharp does not rotate a multi-page image, so an EXIF-rotated one renders as one frame.
      // A TIFF/HEIF collection can contain several document pages without animation timing.
      // Only animated loaders with timing metadata are animations; pages alone are insufficient.
      animated:
        pages > 1 &&
        orientation <= 1 &&
        (format === 'gif' || format === 'webp' || meta.delay !== undefined),
    };
  }

  /** The size that `render` returns for `box`: an SVG can be drawn larger. */
  rasterSize(
    box: DecodeBox,
    source: SourceInfo,
    limits: ResizeLimits,
  ): DecodeBox {
    return source.vector ? svgDrawingSize(box, source, limits) : box;
  }

  /**
   * One upright 8-bit sRGB raster of the first `opts.frames` frames, at least `box` on both sides
   * where the limits allow. A raster image is never enlarged.
   */
  async render(
    bytes: Buffer,
    box: DecodeBox,
    opts: RenderOptions,
  ): Promise<Raster> {
    const { limits, source } = opts;
    if (source.vector) {
      return renderSvg(bytes, box, opts);
    }
    // Never ask for more frames than the source has: a still image yields one.
    const frames = Math.max(1, Math.min(opts.frames, source.pages ?? 1));
    try {
      let img = sharp(bytes, {
        failOn: limits.failOn,
        sequentialRead: true,
        limitInputPixels: limits.inputPixels,
        pages: frames,
      });
      // Sharp cannot rotate a multi-page image; an animated source carries no EXIF orientation.
      if (frames === 1) {
        img = img.rotate();
      }
      const rendering = rawOutput(
        img
          .resize(box.width, box.height, {
            fit: 'outside',
            withoutEnlargement: true,
          })
          .toColorspace('srgb')
          .timeout({ seconds: limits.processingTimeoutSeconds }),
      );
      // Raw pixels carry no animation timing: read it from the header for the encoder, over the
      // frames decoded, never the whole stack.
      const timing =
        frames > 1
          ? sharp(bytes, {
              limitInputPixels: limits.inputPixels,
              pages: frames,
            }).metadata()
          : undefined;
      const [{ raster }, meta] = await Promise.all([rendering, timing]);
      const { info } = raster;
      if (info.frames !== undefined) {
        if (meta?.delay !== undefined) {
          info.delay = meta.delay
            .slice(0, info.frames)
            .map((ms) => Math.min(ms, TIMING_MAX));
        }
        if (meta?.loop !== undefined) {
          info.loop = Math.min(meta.loop, TIMING_MAX);
        }
      }
      return raster;
    } catch (err) {
      throw sharpDecodeError(err, limits);
    }
  }
}

export const decoder = new SharpDecoder();
