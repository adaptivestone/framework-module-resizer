// Child process of svgRaster.ts — never import this module: it reads stdin and exits.
// Renders ONE SVG to a lossless PNG. librsvg renders inside one native call that sharp's
// `.timeout()` cannot interrupt, so the parent runs it here and kills this process at its deadline.
//   argv[2]: JSON { width, height, density, limitInputPixels, timeoutMs }
//   stdin:   the SVG bytes
//   fd 3:    the PNG bytes (a pipe of its own: stdout is discarded, so whatever a host preload
//            prints there cannot reach the image)
//   failure: a message on stderr and a non-zero exit code
// `sharp` resolves from this file's own location (the package), whatever the host's cwd.
import { Socket } from 'node:net';
import sharp from 'sharp';

const { width, height, density, limitInputPixels, timeoutMs } = JSON.parse(
  process.argv[2] ?? '{}',
) as {
  width: number;
  height: number;
  density: number;
  limitInputPixels: number;
  timeoutMs: number;
};

// The render runs on a libuv thread, so this timer still fires during it: a safety net if the
// parent is gone and cannot kill this process. The parent's own deadline comes first.
// `process.exit()` would wait for the render.
setTimeout(
  () => process.kill(process.pid, 'SIGKILL'),
  timeoutMs + 5000,
).unref();

sharp.cache(false);
sharp.concurrency(1);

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

try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const svg = Buffer.concat(chunks);
  // Same safety options as any decode in the worker. A buffer input has no base location, so
  // librsvg loads no external file, URL or stylesheet reference.
  const dpi = await densityFor(svg);
  const png = await sharp(svg, {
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
    .toBuffer();
  // A stream over fd 3 (like process.stdout over a pipe) copes with a non-blocking pipe; exit
  // by draining, not process.exit(), so the whole PNG reaches the parent.
  new Socket({ fd: 3, readable: false, writable: true }).end(png);
} catch (err) {
  process.stderr.write(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
