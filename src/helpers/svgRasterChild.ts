// Child process of svgRaster.ts — never import this module: it reads stdin and exits.
// Renders ONE SVG to a lossless PNG. librsvg renders inside one native call that sharp's
// `.timeout()` cannot interrupt, so the parent runs it here and kills this process at its deadline.
//   argv[2]: JSON { width, height, natural, density, limitInputPixels, timeoutMs }
//   stdin:   the SVG bytes
//   fd 3:    the PNG bytes (a pipe of its own: stdout is discarded, so whatever a host preload
//            prints there cannot reach the image)
//   failure: a message on stderr and a non-zero exit code
// `sharp` resolves from this file's own location (the package), whatever the host's cwd.
import { Socket } from 'node:net';
import sharp from 'sharp';

const { width, height, natural, density, limitInputPixels, timeoutMs } =
  JSON.parse(process.argv[2] ?? '{}') as {
    width: number;
    height: number;
    natural?: { width: number; height: number };
    density: number;
    limitInputPixels: number;
    timeoutMs: number;
  };

// The render runs on a libuv thread, so this timer still fires during it: a safety net if the
// parent is gone and cannot kill this process. The parent's own deadline comes first.
setTimeout(() => process.exit(2), timeoutMs + 5000).unref();

sharp.cache(false);
sharp.concurrency(1);

/**
 * librsvg scales a drawing by its viewBox, or by a width and height that are both set and not in
 * per cent. Any other one would sit at its own size in the corner of a larger raster, so a root
 * without a viewBox gets its natural one. Bytes with no readable root (UTF-16, gzip) are unchanged,
 * and so is an SVG rendered at its own size.
 */
function withViewBox(svg: Buffer): Buffer {
  if (
    !natural ||
    (Math.round(natural.width) === width &&
      Math.round(natural.height) === height)
  ) {
    return svg;
  }
  // One character per byte. A comment before the root can hold an `<svg` of its own.
  const text = svg
    .toString('latin1')
    .replace(/<!--.*?-->/gs, (comment) => ' '.repeat(comment.length));
  const root = /<(?:[\w.-]+:)?svg(?=[\s/>])((?:[^"'>]|"[^"]*"|'[^']*')*)/.exec(
    text,
  );
  if (!root || /\sviewBox\s*=/.test(root[1])) {
    return svg;
  }
  const at = root.index + root[0].length - root[1].length;
  return Buffer.concat([
    svg.subarray(0, at),
    Buffer.from(` viewBox="0 0 ${natural.width} ${natural.height}"`),
    svg.subarray(at),
  ]);
}

try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  // Same safety options as any decode in the worker. A buffer input has no base location, so
  // librsvg loads no external file, URL or stylesheet reference.
  const png = await sharp(withViewBox(Buffer.concat(chunks)), {
    density,
    failOn: 'warning',
    limitInputPixels,
  })
    // Sharp reloads an SVG at the scale of the resize, so this is a vector render, not a bitmap
    // resize. Scaling by `density` would also change what pt, mm and in mean inside the drawing.
    // `inside` takes the smaller scale of the two sides, so the raster never exceeds the size.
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
