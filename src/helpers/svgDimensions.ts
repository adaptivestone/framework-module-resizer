import sharp from 'sharp';

// librsvg refuses a raster whose side is larger than this.
const SVG_MAX_SIDE = 32767;
// libvips cannot hold a larger side, not even in a header.
const VIPS_MAX_SIDE = 100_000_000;

/**
 * Read fractional SVG dimensions without rendering. The 72 dpi header rounds to pixels; a
 * denser header preserves the aspect ratio (1000×0.6 otherwise looks like 1000×1). The margins
 * account for rounding when choosing a density within the input pixel limit.
 */
export async function svgNaturalSize(
  svg: Buffer,
  roundedW: number,
  roundedH: number,
  inputPixels: number,
  timeoutSeconds: number,
): Promise<{ width: number; height: number }> {
  const [w, h] = [roundedW + 2, roundedH + 2];
  const density = Math.max(
    72,
    Math.min(
      100_000,
      Math.floor(
        72 *
          Math.sqrt(
            Math.min(
              inputPixels / (w * h),
              VIPS_MAX_SIDE / w,
              VIPS_MAX_SIDE / h,
            ),
          ),
      ),
    ),
  );
  // No pixel limit: a side in mm, in or pt can pass it here, and a header allocates no pixels.
  // The caller has checked the size at 72 dpi.
  const meta = await sharp(svg, { density, limitInputPixels: false })
    .timeout({ seconds: timeoutSeconds })
    .metadata();
  const scale = density / 72;
  const side = (scaled: number | undefined, rounded: number) => {
    if (scaled === undefined) {
      return rounded;
    }
    // A side in px grows with the density, one in mm, in or pt with its square: the density
    // also sets how many pixels an inch has. The one near the 72 dpi header is the size.
    const off = (size: number) => Math.abs(size - rounded);
    const [linear, squared] = [scaled / scale, scaled / scale ** 2];
    const size = off(squared) < off(linear) ? squared : linear;
    // Neither is near when the drawing's extent sets the size and mixes both kinds of unit.
    if (off(size) <= 1 / scale || off(size) > 1) {
      return rounded;
    }
    // The denser header rounds too, but the side rounded to `rounded`: it is not under half less.
    return Math.max(size, rounded - 0.5);
  };
  return {
    width: side(meta.width, roundedW),
    height: side(meta.height, roundedH),
  };
}

/**
 * Size of the shared SVG raster, and the density to open the source with: the source at
 * `largestScale` or a little above, or undefined when the capped raster has a zero-sized side.
 * Only a limit takes it below the natural size: a stroke that does not scale, say, would grow
 * thicker in the smaller drawing. librsvg covers a fractional edge pixel only partly, which leaves
 * a light line there. So a whole source is drawn up to a quarter larger when that makes both sides
 * whole, unless that is over a limit.
 *
 * The density scales nothing that a resize can: it would also change what pt, mm and in mean inside
 * the drawing.
 */
export function svgRasterSize(
  width: number,
  height: number,
  {
    pixelBudget,
    largestScale = 1,
  }: { pixelBudget: number; largestScale?: number },
): { width: number; height: number; density: number } | undefined {
  const isWhole = Number.isInteger(width) && Number.isInteger(height);
  let sideScale = SVG_MAX_SIDE / Math.max(width, height);
  let density = 72;
  if (sideScale < 1) {
    // Sharp cannot open such a source at its own size, so only here the density scales it.
    density = Math.floor(72 * sideScale);
    sideScale = density / 72;
  } else if (!isWhole) {
    // Sharp's scale of a fractional side can be a little larger, since the header rounds that side.
    sideScale = Math.max(1, SVG_MAX_SIDE / (Math.max(width, height) + 1));
  }
  const maxScale = Math.min(
    Math.sqrt(pixelBudget / (width * height)),
    sideScale,
  );
  // A box counts a fractional side up, 595.28 as 596, and that is not worth a resampling. Less than
  // one step of the density is no enlargement.
  const wanted =
    !isWhole && largestScale < 73 / 72 ? 1 : Math.max(1, largestScale);
  let whole = wanted;
  if (isWhole) {
    const long = Math.max(width, height);
    // The epsilon keeps a float product such as 100 × 1.1 at 110, not 111.
    const up = (n: number) => Math.ceil(n - 1e-6);
    const first = up(long * wanted);
    for (let side = first; side <= first * 1.25; side++) {
      const other = (side * Math.min(width, height)) / long;
      // An edge pixel covered to 31/32 looks full.
      if (up(other) - other <= 1 / 32) {
        whole = side / long;
        break;
      }
    }
  }
  const scale = whole <= maxScale ? whole : Math.min(wanted, maxScale);
  if (scale > 1 && !isWhole) {
    // Sharp scales by a header in whole pixels, and only a denser one has the right proportions.
    density = Math.min(100_000, Math.floor(72 * scale));
  }
  const sides = (round: (n: number) => number) => ({
    width: round(width * scale),
    height: round(height * scale),
    density,
  });
  const size = sides(Math.round);
  if (size.width < 1 || size.height < 1) {
    return undefined;
  }
  return size.width * size.height <= pixelBudget
    ? size
    : sides((n) => Math.max(1, Math.floor(n)));
}
