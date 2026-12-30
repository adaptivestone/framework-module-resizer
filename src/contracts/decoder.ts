// What the decoder measures and returns. A pipeline step gets the same `SourceInfo` and `Raster`.
import type { ResizeLimits } from '../types.d.ts';

/** What `inspect` measured. */
export interface SourceInfo {
  /** Stored as `original.format`. */
  format: string;
  /** Stored as `original.contentType`. */
  contentType: string;
  /** Display size of one frame (upright). An SVG may have a fractional one. */
  width: number;
  height: number;
  /** Frames in the source; absent = 1. */
  pages?: number;
  /** More than one frame AND renderable as an animation: no EXIF orientation. */
  animated?: boolean;
  /** An SVG: the own-size rule is off, and the box may exceed width × height. */
  vector?: boolean;
}

/** The size `render` should cover, in display pixels. */
export interface DecodeBox {
  width: number;
  height: number;
}

export interface RenderOptions {
  limits: ResizeLimits;
  /** Aborts when the task does: it stops the drawing of an SVG. */
  signal?: AbortSignal;
  /** What `inspect` returned for these bytes. */
  source: SourceInfo;
  /** How many frames to decode (1 = the first frame only). */
  frames: number;
}

export interface RasterInfo {
  /** One frame. */
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
  /** Absent = 1; frames are stacked top to bottom in `data`. */
  frames?: number;
  /** Animation timing (ms per frame, and the loop count), kept for the encoder. */
  delay?: number[];
  loop?: number;
  /** True only when the bytes really are premultiplied. */
  premultiplied?: boolean;
}

/** Raw pixels: 8-bit, sRGB, upright (display orientation). */
export interface Raster {
  data: Buffer;
  info: RasterInfo;
}
