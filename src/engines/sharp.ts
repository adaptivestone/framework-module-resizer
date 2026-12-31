// The two pixel operations after a decode, resize and encode, through Sharp. A Sharp call cannot be
// cancelled: `limits.processingTimeoutSeconds` bounds each one, except an AVIF encode, which it does
// not interrupt.
import sharp, { type FormatEnum, type OutputOptions } from 'sharp';
import type { Raster } from '../contracts/decoder.ts';
import { ResizeConfigError } from '../errors.ts';
import { isAvifBuffer } from '../helpers/imageFormat.ts';
import type { ResizeConfig, ResizeLimits } from '../types.d.ts';
import { rasterInput, readRaster } from './sharpRaster.ts';

export interface ResizeRequest {
  width: number;
  height: number;
  /**
   * fill: the whole frame into exactly this size. cover: scaled to cover this size, centre crop.
   * outside: scaled to cover it by one factor for both sides, not cropped.
   */
  mode: 'fill' | 'cover' | 'outside';
  sharpen: boolean;
}

export type EncodeSettings = Pick<ResizeConfig, 'encode' | 'limits'>;

export interface EncodedImage {
  data: Buffer;
  format: string; // what the bytes are; also the preview's file extension
  contentType: string;
  width: number;
  height: number; // of one frame
}

// Preview image formats only. Sharp can also write raw pixels and Deep Zoom archives.
// A fixed table, because `output.alias` is incomplete and a global libvips
// reports outputs toFormat() refuses. Aliases are listed: a host with `formats: ['jpg']` works
// today, and renaming it would regenerate its previews.
const TO_FORMAT_IDS: Readonly<Record<string, readonly string[]>> = {
  jpeg: ['jpeg', 'jpe', 'jpg'],
  png: ['png'],
  webp: ['webp'],
  tiff: ['tiff', 'tif'],
  gif: ['gif'],
  heif: ['heif', 'heic', 'avif'],
  jp2: ['jp2', 'jpx', 'j2k', 'j2c'],
  jxl: ['jxl'],
};

function writableIds(): string[] {
  const available = sharp.format as unknown as Record<
    string,
    { output?: { buffer?: boolean } } | undefined
  >;
  return Object.entries(TO_FORMAT_IDS)
    .filter(([entry]) => available[entry]?.output?.buffer === true)
    .flatMap(([, ids]) => ids);
}

/**
 * One delay per frame: a shorter list repeats its last delay (the GIF encoder writes 0 for a frame
 * without one, which plays it as fast as the viewer can), a longer one is cut.
 */
function delayPerFrame(delay: readonly number[], frames: number): number[] {
  return Array.from(
    { length: frames },
    (_, i) => delay[Math.min(i, delay.length - 1)],
  );
}

/** A class, so that a test can replace a method on its prototype. */
export class SharpEngine {
  readonly formats: readonly string[] = writableIds();

  /** Encodes a tiny image per format, so that a wrong setting fails at startup. */
  async verify(
    formats: readonly string[],
    settings: EncodeSettings,
  ): Promise<void> {
    const raster: Raster = {
      data: Buffer.alloc(4 * 4 * 4, 255),
      info: { width: 4, height: 4, channels: 4 },
    };
    for (const format of formats) {
      try {
        await this.encode(raster, format, settings);
      } catch (cause) {
        throw new ResizeConfigError(
          `resize config: encode.formats.${format} cannot encode: ${cause instanceof Error ? cause.message : String(cause)}`,
          { code: 'RESIZE_CONFIG_INVALID', cause },
        );
      }
    }
  }

  /** One frame resized, as sRGB. */
  resize(
    frame: Raster,
    { width, height, mode, sharpen }: ResizeRequest,
    limits: ResizeLimits,
  ): Promise<Raster> {
    const img = sharp(frame.data, rasterInput(frame))
      .resize(width, height, { fit: mode })
      .toColorspace('srgb')
      .timeout({ seconds: limits.processingTimeoutSeconds });
    return readRaster(sharpen ? img.sharpen() : img);
  }

  /**
   * One frame, or `info.frames` of them for an animated format. Transparency is put on
   * `encode.flatten.background` for the formats listed there.
   */
  async encode(
    raster: Raster,
    format: string,
    { encode, limits }: EncodeSettings,
  ): Promise<EncodedImage> {
    const options = encode.formats[format] ?? {};
    // Without a format conversion Sharp would return the raw pixels.
    if (options.force === false) {
      throw new ResizeConfigError(
        `resize: Sharp cannot use force: false for '${format}'`,
        { code: 'RESIZE_CONFIG_INVALID' },
      );
    }
    const { channels, frames = 1, delay, loop } = raster.info;
    let img = sharp(raster.data, rasterInput(raster));
    if (
      (channels === 2 || channels === 4) &&
      encode.flatten.formats.includes(format)
    ) {
      img = img.flatten({ background: encode.flatten.background });
    }
    // Raw pixels carry no timing: without the source's, an animation plays at the encoder's
    // default speed and loops once.
    const timing =
      frames > 1
        ? {
            ...(delay !== undefined && delay.length > 0
              ? { delay: delayPerFrame(delay, frames) }
              : {}),
            ...(loop !== undefined ? { loop } : {}),
          }
        : {};
    const { data, info } = await img
      .toFormat(
        format as keyof FormatEnum,
        { ...timing, ...options } as OutputOptions,
      )
      .timeout({ seconds: limits.processingTimeoutSeconds })
      .toBuffer({ resolveWithObject: true });
    // Sharp reports AVIF output through its HEIF container id; the brands in the bytes tell them
    // apart, so a configured `heif: { compression: 'av1' }` gets the AVIF type and extension too.
    const written =
      info.format === 'heif' && isAvifBuffer(data) ? 'avif' : info.format;
    if (
      !TO_FORMAT_IDS[info.format]?.includes(format) ||
      (format === 'avif' && written !== 'avif')
    ) {
      throw new ResizeConfigError(
        `resize: Sharp returned '${written}' for '${format}'`,
        { code: 'RESIZE_CONFIG_INVALID' },
      );
    }
    return {
      data,
      format: written,
      contentType: `image/${written}`,
      width: info.width,
      height: info.pageHeight ?? info.height,
    };
  }
}

export const engine = new SharpEngine();
