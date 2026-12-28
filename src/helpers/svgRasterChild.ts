// Child process of svgRaster.ts — never import this module: it reads stdin and exits.
// Renders ONE SVG to a lossless PNG. librsvg renders inside one native call that sharp's
// `.timeout()` cannot interrupt, so the parent runs it here and kills this process at its deadline.
//   argv[2]: JSON { width, height, natural, limitInputPixels, timeoutMs }
//   stdin:   the SVG bytes
//   fd 3:    the PNG bytes (a pipe of its own: stdout is discarded, so whatever a host preload
//            prints there cannot reach the image)
//   failure: a message on stderr and a non-zero exit code
// `sharp` resolves from this file's own location (the package), whatever the host's cwd.
import { Socket } from 'node:net';
import sharp from 'sharp';

const { width, height, natural, limitInputPixels, timeoutMs } = JSON.parse(
  process.argv[2] ?? '{}',
) as {
  width: number;
  height: number;
  natural?: { width: number; height: number };
  limitInputPixels: number;
  timeoutMs: number;
};

// The render runs on a libuv thread, so this timer still fires during it: a safety net if the
// parent is gone and cannot kill this process. The parent's own deadline comes first.
setTimeout(() => process.exit(2), timeoutMs + 5000).unref();

sharp.cache(false);
sharp.concurrency(1);

/**
 * The SVG with the raster's size on its root, so that librsvg scales it exactly. Sharp's own scale
 * is right only for whole sides and a drawing that librsvg can scale: it takes the scale from the
 * header, whose sides are rounded, a drawing without a viewBox may stay at its own size, and it
 * opens no side over 32767. Bytes with no readable root (UTF-16, gzip) are left to it.
 */
function atRasterSize(svg: Buffer): Buffer {
  if (
    !natural ||
    (Math.round(natural.width) === width &&
      Math.round(natural.height) === height)
  ) {
    return svg;
  }
  // One character per byte. A comment or an entity before the root can hold an `<svg` of its own.
  // Every part below starts in one way only, so hostile markup cannot make the search slow.
  const text = svg.toString('latin1');
  const comment = '<!--(?:(?!-->).)*-->';
  const instruction = '<\\?(?:(?!\\?>).)*\\?>';
  const quoted = `"[^"]*"|'[^']*'`;
  const subset = `\\[(?:[^\\]"'<]|${comment}|${instruction}|<(?!!--|\\?)|${quoted})*\\]\\s*`;
  const prolog = new RegExp(
    `\\xEF\\xBB\\xBF|\\s+|${instruction}|${comment}|<!DOCTYPE(?:[^[>"']|${quoted})*(?:${subset})?>`,
    'sy',
  );
  let start = 0;
  while (prolog.test(text)) {
    start = prolog.lastIndex;
  }
  const rootTag = /(<(?:[\w.-]+:)?svg)(?=[\s/>])((?:[^"'>]|"[^"]*"|'[^']*')*)/y;
  rootTag.lastIndex = start;
  const root = rootTag.exec(text);
  if (!root) {
    return svg;
  }
  const [tag, name = '', attributes = ''] = root;
  const own = new Map<string, string>();
  const others = attributes.replace(
    /\s([\w:.-]+)\s*=\s*("[^"]*"|'[^']*')/g,
    (whole, key: string, value: string) => {
      if (!/^(?:width|height|viewBox|preserveAspectRatio|style)$/.test(key)) {
        return whole;
      }
      own.set(key, value);
      return '';
    },
  );
  const box = (own.get('viewBox') ?? '""')
    .slice(1, -1)
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  // librsvg ignores a viewBox it cannot read.
  const viewBox =
    box.length === 4 && box.every(Number.isFinite)
      ? box
      : [0, 0, natural.width, natural.height];
  const [, , boxWidth = 0, boxHeight = 0] = viewBox;
  // A drawing that misses its raster by a part of a pixel, from rounding, fills it.
  const fit = Math.min(width / boxWidth, height / boxHeight);
  const fills =
    width - boxWidth * fit < 1 && height - boxHeight * fit < 1
      ? '"none"'
      : own.get('preserveAspectRatio');
  // A stylesheet can size the root too, and wins over the attributes.
  const style = own.get('style') ?? '""';
  const size = `;width:${width}px!important;height:${height}px!important`;
  return Buffer.from(
    `${text.slice(0, root.index)}${name} width="${width}" height="${height}" viewBox="${viewBox.join(' ')}"${
      fills ? ` preserveAspectRatio=${fills}` : ''
    } style=${style.slice(0, -1)}${size}${style.slice(-1)}${others}${text.slice(root.index + tag.length)}`,
    'latin1',
  );
}

try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  // Same safety options as any decode in the worker. A buffer input has no base location, so
  // librsvg loads no external file, URL or stylesheet reference.
  const png = await sharp(atRasterSize(Buffer.concat(chunks)), {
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
