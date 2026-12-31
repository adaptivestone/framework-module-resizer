// Child process of svgRaster.ts — never import this module: it reads stdin and exits.
// Measures ONE SVG, or renders it to a lossless PNG. librsvg works inside one native call that nothing
// can interrupt, so the parent runs it here and kills this process at its deadline.
//   argv[2]: JSON { measure: true, limitInputPixels, timeoutMs }, or
//            { width, height, density, limitInputPixels, timeoutMs }
//   stdin:   the SVG bytes
//   fd 3:    the JSON of an SvgSize or { error }, or the PNG bytes (a pipe of its own: stdout is
//            discarded, so whatever a host preload prints there cannot reach the answer)
//   failure: a message on stderr and a non-zero exit code
// `sharp` resolves from this file's own location (the package), whatever the host's cwd. A bundle
// keeps this one file, so it imports no other.
import { Socket } from 'node:net';
import sharp from 'sharp';
import type { SvgSize } from './svgRaster.ts';

const { measure, width, height, density, limitInputPixels, timeoutMs } =
  JSON.parse(process.argv[2] ?? '{}') as {
    measure?: true;
    width: number;
    height: number;
    density: number;
    limitInputPixels: number;
    timeoutMs: number;
  };

// librsvg runs on a libuv thread, so this timer still fires during it: a safety net if the parent is
// gone and cannot kill this process. The parent's own deadline comes first. `process.exit()` would
// wait for librsvg.
setTimeout(
  () => process.kill(process.pid, 'SIGKILL'),
  timeoutMs + 5000,
).unref();

sharp.cache(false);
sharp.concurrency(1);

// libvips cannot hold a larger side, not even in a header.
const VIPS_MAX_SIDE = 100_000_000;

/**
 * Read fractional SVG dimensions without rendering. The 72 dpi header rounds to pixels; a
 * denser header preserves the aspect ratio (1000×0.6 otherwise looks like 1000×1). The margins
 * account for rounding when choosing a density within the input pixel limit.
 */
async function naturalSize(
  svg: Buffer,
  roundedW: number,
  roundedH: number,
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
              limitInputPixels / (w * h),
              VIPS_MAX_SIDE / w,
              VIPS_MAX_SIDE / h,
            ),
          ),
      ),
    ),
  );
  // No pixel limit: a side in mm, in or pt can pass it here, and a header allocates no pixels. The
  // size at 72 dpi was within it.
  const meta = await sharp(svg, {
    density,
    limitInputPixels: false,
  }).metadata();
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

async function sizeOf(svg: Buffer): Promise<SvgSize> {
  const { width, height } = await sharp(svg, { limitInputPixels }).metadata();
  return { width, height, natural: await naturalSize(svg, width, height) };
}

/**
 * Sharp takes the scale of a resize from the header, whose sides are whole pixels: 10.5 counts as 11.
 * So a source with a fractional side asks for a `density` that makes its header as large as the
 * raster. A side in mm, in or pt grows with the square of the density, and what is drawn in it
 * would not: such a source keeps 72 dpi.
 */
async function densityFor(svg: Buffer): Promise<number> {
  if (density <= 72) {
    return density;
  }
  try {
    const header = await sharp(svg, {
      density,
      limitInputPixels: false,
    }).metadata();
    const grown = Math.max(header.width / width, header.height / height);
    return grown > Math.sqrt(density / 72) ? 72 : density;
  } catch {
    // The square is over what libvips can hold.
    return 72;
  }
}

async function render(svg: Buffer): Promise<Buffer> {
  const dpi = await densityFor(svg);
  return (
    sharp(svg, {
      density: dpi,
      failOn: 'warning',
      // A denser header can be a pixel larger than the raster, which is within the limit.
      limitInputPixels: dpi > 72 ? false : limitInputPixels,
    })
      // Sharp reloads an SVG at the scale of the resize, so this is a vector render, not a bitmap
      // resize. `inside` takes the smaller scale of the two sides: the larger one, of a side rounded
      // up, could take the other side over the limit of librsvg.
      .resize(width, height, { fit: 'inside' })
      .png({ compressionLevel: 1 })
      .toBuffer()
  );
}

try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  // A buffer input has no base location, so librsvg loads no external file, URL or stylesheet.
  const svg = Buffer.concat(chunks);
  const answer = measure
    ? JSON.stringify(
        // Sharp's message says what is wrong with the file: the parent reads it.
        await sizeOf(svg).catch((err: Error) => ({ error: err.message })),
      )
    : await render(svg);
  // A stream over fd 3 (like process.stdout over a pipe) copes with a non-blocking pipe. Exit once
  // everything is written: a timer of a host preload would keep this process alive.
  new Socket({ fd: 3, readable: false, writable: true }).end(answer, () =>
    process.exit(),
  );
} catch (err) {
  process.stderr.write(err instanceof Error ? err.message : String(err), () =>
    process.exit(1),
  );
}
