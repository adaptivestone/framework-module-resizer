// SVG originals through the decoder: real Sharp and the real render child on tiny in-memory SVGs.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { afterEach, mock, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { ResizeError } from '../errors.ts';
import { maybeSvg } from '../helpers/imageFormat.ts';
import { svgRasterSize } from '../helpers/svgDimensions.ts';
import { makeImageConfig } from '../testHelpers/resizeConfig.ts';
import { SharpDecoder } from './sharp.ts';

const limits = makeImageConfig().limits;

/** An empty SVG with the given `width` and `height` attributes. */
function sizedSvg(width: number | string, height: number | string): Buffer {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`,
  );
}

const smallSvg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="red"/></svg>',
);

// Six turbulence-filtered rects: librsvg needs more than 10 s for this 488-byte SVG, inside one
// native call that sharp's `.timeout()` cannot interrupt.
const heavySvg = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><filter id="f" x="0" y="0" width="1" height="1"><feTurbulence baseFrequency="0.02" numOctaves="10"/></filter>${'<rect width="100%" height="100%" filter="url(#f)"/>'.repeat(6)}</svg>`,
);

/** A check for a rejection: a ResizeError with `code` and `retryable: false`. */
function nonRetryable(code: string) {
  return (err: unknown) => {
    assert.ok(ResizeError.isResizeError(err), String(err));
    assert.equal(err.code, code);
    assert.equal(err.retryable, false);
    return true;
  };
}

afterEach(() => {
  mock.restoreAll();
});

test('maybeSvg misses no SVG that Sharp reads, and takes no raster image for one', async () => {
  const drawing =
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
  const spellings = [
    '',
    '\ufeff',
    '\ufeff\r\n\t ',
    ' '.repeat(5000),
    '\0',
    '\v',
    '\u00a0',
    'x',
    `<!--${'x'.repeat(5000)}-->`,
    '<!-- é -->',
    '<!DOCTYPE svg>',
    '<?xml version="1.0" encoding="ISO-8859-1"?>',
    '<?xml version="1.0" encoding="UTF-16"?>',
  ].flatMap((before) =>
    (['utf8', 'latin1', 'utf16le'] as const).map((encoding) =>
      Buffer.from(before + drawing, encoding),
    ),
  );
  let read = 0;
  for (const bytes of [...spellings, gzipSync(drawing)]) {
    const format = await sharp(bytes)
      .metadata()
      .then(
        (meta) => meta.format,
        () => undefined,
      );
    if (format === 'svg') {
      read++;
      assert.equal(maybeSvg(bytes), true, bytes.toString('latin1', 0, 60));
    }
  }
  assert.ok(read > 10, `Sharp read ${read} of them`);

  const pixels = sharp({
    create: { width: 9, height: 9, channels: 3, background: 'red' },
  });
  for (const format of [
    'jpeg',
    'png',
    'webp',
    'avif',
    'gif',
    'tiff',
  ] as const) {
    const bytes = await pixels.clone().withXmp(drawing)[format]().toBuffer();
    assert.equal(maybeSvg(bytes), false, format);
  }
});

test('inspect reports the natural size, the SVG content type and that the source is vector', async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="120px" height="80px" viewBox="0 0 12 8"><rect width="12" height="8"/></svg>',
  );
  assert.deepEqual(await new SharpDecoder().inspect(svg, limits), {
    format: 'svg',
    contentType: 'image/svg+xml',
    width: 120,
    height: 80,
    vector: true,
  });
});

test('inspect reads no markup in this process: it is untrusted', async () => {
  const spawn = mock.method(childProcess, 'spawn');
  const decoder = new SharpDecoder();
  for (const body of [smallSvg, gzipSync(smallSvg), Buffer.from('<html>')]) {
    const calls = spawn.mock.callCount();
    await decoder.inspect(body, limits).catch(() => {});
    assert.equal(spawn.mock.callCount(), calls + 1);
  }
});

test('inspect keeps a fractional side', async () => {
  const info = await new SharpDecoder().inspect(sizedSvg(1000, 0.6), limits);
  assert.equal(info.width, 1000);
  assert.ok(Math.abs(info.height - 0.6) < 0.01, String(info.height));
});

test('inspect measures an SVG sized in physical units at 72 dpi', async () => {
  const shape = (attributes: string, inner = '') =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${inner}</svg>`,
    );
  for (const [svg, width, height] of [
    [sizedSvg('5in', '4in'), 360, 288],
    [sizedSvg('100pt', '50pt'), 100, 50],
    [sizedSvg('210mm', '297mm'), 595.276, 841.89],
    // One side in millimetres: the other in pixels, or taken from the viewBox.
    [sizedSvg('210mm', 300), 595.276, 300],
    [shape('width="21cm" viewBox="0 0 210 297"'), 595.276, 841.89],
    [sizedSvg('1000pt', 0.6), 1000, 0.6],
    // A hairline: the header rounds it to one pixel, so it is never measured under half of one.
    [sizedSvg(1000, 0.5), 1000, 0.5],
    [sizedSvg('0.5pt', 1000), 0.5, 1000],
    // No size at all: the drawing's own, here 5in × 4in and a stroke in pixels.
    [
      shape(
        '',
        '<rect width="5in" height="4in" stroke="red" stroke-width="20"/>',
      ),
      380,
      308,
    ],
  ] as const) {
    const info = await new SharpDecoder().inspect(svg, limits);
    const message = `${svg}: ${info.width}×${info.height}`;
    assert.ok(Math.abs(info.width - width) < 0.01, message);
    assert.ok(Math.abs(info.height - height) < 0.01, message);
  }
});

test('an SVG without a raster pixel on a side is RESIZE_SVG_DIMENSIONS_UNSUPPORTED, retryable false', async () => {
  const decoder = new SharpDecoder();
  for (const [width, height] of [
    [1, 100000],
    [100000, 1],
    [0.6, 40000],
    [1, 65535],
  ]) {
    await assert.rejects(
      decoder.inspect(sizedSvg(width, height), limits),
      nonRetryable('RESIZE_SVG_DIMENSIONS_UNSUPPORTED'),
      `${width}×${height}`,
    );
  }
  for (const [width, height] of [
    [1, 40000],
    [40000, 1],
    [0.7, 40000],
    [1, 65534],
  ]) {
    const info = await decoder.inspect(sizedSvg(width, height), limits);
    assert.equal(info.format, 'svg', `${width}×${height}`);
  }
});

test('inspect reports unreadable markup as RESIZE_SOURCE_DAMAGED and the pixel limit as RESIZE_SOURCE_TOO_LARGE', async () => {
  const decoder = new SharpDecoder();
  // An SVG with no size, and markup that does not parse: neither can ever render.
  for (const body of [
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><g></svg>',
  ]) {
    await assert.rejects(
      decoder.inspect(Buffer.from(body), limits),
      (err: ResizeError) => {
        assert.equal(err.code, 'RESIZE_SOURCE_DAMAGED', err.message);
        assert.equal(err.retryable, false);
        assert.doesNotMatch(err.message, /failOn/);
        return true;
      },
    );
  }
  await assert.rejects(
    decoder.inspect(sizedSvg(100, 100), { ...limits, inputPixels: 100 }),
    (err: ResizeError) => {
      assert.equal(err.code, 'RESIZE_SOURCE_TOO_LARGE', err.message);
      assert.equal(err.retryable, false);
      return true;
    },
  );
});

test('inspect checks limits.sourcePixels before the dimension probe', async () => {
  // 1×100000 is over both limits: the pixel count is what it reports.
  await assert.rejects(
    new SharpDecoder().inspect(sizedSvg(1, 100000), {
      ...limits,
      sourcePixels: 1000,
    }),
    (err) => {
      nonRetryable('RESIZE_SOURCE_TOO_LARGE')(err);
      assert.match(
        (err as Error).message,
        /^resize: SVG 1x100000 exceeds limits\.sourcePixels \(1000\)$/,
      );
      return true;
    },
  );
});

test('render runs one child process and returns RGBA at the box', async () => {
  const decoder = new SharpDecoder();
  const source = await decoder.inspect(smallSvg, limits);
  const spawn = mock.method(childProcess, 'spawn');
  const raster = await decoder.render(
    smallSvg,
    { width: 2000, height: 1000 },
    { limits, source, frames: 1 },
  );
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(raster.info, { width: 2000, height: 1000, channels: 4 });
  assert.equal(raster.data.length, 2000 * 1000 * 4);
});

test('render never goes below the natural size', async () => {
  const decoder = new SharpDecoder();
  const source = await decoder.inspect(smallSvg, limits);
  const raster = await decoder.render(
    smallSvg,
    { width: 10, height: 5 },
    { limits, source, frames: 1 },
  );
  assert.deepEqual(raster.info, { width: 20, height: 10, channels: 4 });
});

test('a render over limits.processingTimeoutSeconds is RESIZE_SVG_RENDER_TIMEOUT, retryable false, without a media id', {
  timeout: 8000,
}, async () => {
  const decoder = new SharpDecoder();
  const source = await decoder.inspect(heavySvg, limits);
  await assert.rejects(
    decoder.render(
      heavySvg,
      { width: 1000, height: 1000 },
      {
        limits: { ...limits, processingTimeoutSeconds: 0.3 },
        source,
        frames: 1,
      },
    ),
    (err) => {
      nonRetryable('RESIZE_SVG_RENDER_TIMEOUT')(err);
      assert.equal((err as { mediaId?: unknown }).mediaId, undefined);
      return true;
    },
  );
});

test('render takes the larger scale of a box that is not proportional to the source', async () => {
  const decoder = new SharpDecoder();
  const source = await decoder.inspect(smallSvg, limits);
  // 20×10 into 200×400: the height needs ×40, so the raster is 800×400.
  const raster = await decoder.render(
    smallSvg,
    { width: 200, height: 400 },
    { limits, source, frames: 1 },
  );
  assert.deepEqual(raster.info, { width: 800, height: 400, channels: 4 });
});

test('render scales down an SVG with a side over the 32767 pixels of the renderer', async () => {
  const decoder = new SharpDecoder();
  for (const [width, height, expected] of [
    [1, 40000, [1, 32222]],
    [40000, 100, [32222, 81]],
  ] as const) {
    const svg = sizedSvg(width, height);
    const source = await decoder.inspect(svg, limits);
    const { info } = await decoder.render(
      svg,
      { width, height },
      { limits, source, frames: 1 },
    );
    assert.deepEqual([info.width, info.height], expected);
  }
});

test('an SVG with a fractional side leaves no empty strip in its enlarged raster', async () => {
  const decoder = new SharpDecoder();
  await Promise.all(
    (
      [
        [200, 1.5, 4, [800, 6]],
        [1000, 0.6, 10, [10000, 6]],
        [24.5, 1.5, 4, [98, 6]],
        [23.4, 18.7, 1.1, [26, 21]],
        ['210mm', '297mm', 2, [1191, 1684]],
      ] as const
    ).map(async ([width, height, scale, expected]) => {
      // The x and y of a root mean nothing, whatever holds the drawing.
      const svg = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" x="5" y="5" width="${width}" height="${height}"><rect width="100%" height="100%"/></svg>`,
      );
      const source = await decoder.inspect(svg, limits);
      const box = {
        width: source.width * scale,
        height: source.height * scale,
      };
      const { data, info } = await decoder.render(svg, box, {
        limits,
        source,
        frames: 1,
      });
      const message = `${width}×${height} × ${scale}`;
      assert.deepEqual([info.width, info.height], expected, message);
      // An edge pixel can be covered in part, but none is empty.
      const lowest = Math.min(...new Set(data.filter((_, i) => i % 4 === 3)));
      assert.ok(lowest > 150, `${message}: ${lowest}`);
    }),
  );
});

test('a thin SVG is enlarged up to the side limit of the renderer', async () => {
  const decoder = new SharpDecoder();
  await Promise.all(
    [
      [1000, 2],
      [1200, 5],
      [1600, 12],
      [2, 1000],
      [1200, 1.4],
      [600, 2.4],
      [1460.13, 3.2, 'pt'],
      [3.3, 700.4, 'pt'],
      [51.51, 0.4, 'cm'],
    ].map(async ([width = 0, height = 0, unit = '']) => {
      const svg = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}${unit}" height="${height}${unit}"><rect width="100%" height="100%"/></svg>`,
      );
      const source = await decoder.inspect(svg, limits);
      const box = { width: source.width * 200, height: source.height * 200 };
      const { info } = await decoder.render(svg, box, {
        limits,
        source,
        frames: 1,
      });
      const message = `${width}×${height}${unit}`;
      const longest = Math.max(info.width, info.height);
      assert.ok(
        longest > 32_000 && longest <= 32_767,
        `${message}: ${longest}`,
      );
      const ratio = info.width / info.height / (source.width / source.height);
      assert.ok(Math.abs(ratio - 1) < 0.15, `${message}: ${ratio}`);
    }),
  );
});

test('an enlarged SVG with fractional sides in pixels is as sharp as at a higher density', async () => {
  const decoder = new SharpDecoder();
  await Promise.all(
    [
      [10.5, 10.5, 48],
      [17.5, 17.5, 28],
      [1.5, 1.5, 300],
      [50.25, 40.5, 8],
      [300.5, 2.5, 4],
    ].map(async ([width = 0, height = 0, scale = 0]) => {
      const svg = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#fff"/><rect width="${width / 2}" height="${height}"/></svg>`,
      );
      const source = await decoder.inspect(svg, limits);
      const box = { width: width * scale, height: height * scale };
      const { data, info } = await decoder.render(svg, box, {
        limits,
        source,
        frames: 1,
      });
      const message = `${width}×${height} × ${scale}`;
      assert.deepEqual([info.width, info.height], [box.width, box.height]);
      const expected = await sharp(svg, { density: 72 * scale })
        .raw()
        .toBuffer();
      assert.ok(data.equals(expected), message);
    }),
  );
});

test('a small SVG with fractional sides is sharp when enlarged by a part of a pixel', async () => {
  const decoder = new SharpDecoder();
  await Promise.all(
    [
      [15.2, 16],
      [24.3, 25],
      [48.3, 49],
    ].map(async ([side = 0, wanted = 0]) => {
      const svgOf = (size: number) =>
        Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${wanted} ${wanted}"><path d="M1 0V99M4 0V99M9 0V99" stroke="#000" transform="translate(.5)"/></svg>`,
        );
      const svg = svgOf(side);
      const source = await decoder.inspect(svg, limits);
      const { data, info } = await decoder.render(
        svg,
        { width: wanted, height: wanted },
        { limits, source, frames: 1 },
      );
      assert.deepEqual([info.width, info.height], [wanted, wanted]);
      const exact = await sharp(svgOf(wanted)).raw().toBuffer();
      const off = data.reduce(
        (sum, v, i) => sum + Math.abs(v - (exact[i] ?? 0)),
        0,
      );
      assert.ok(off / data.length < 3, `${side}: ${off / data.length}`);
    }),
  );
});

test('an SVG as long as the side limit of the renderer is drawn at its own size', async () => {
  const decoder = new SharpDecoder();
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32766.5" height="0.5"/>',
  );
  const source = await decoder.inspect(svg, limits);
  const { info } = await decoder.render(svg, source, {
    limits,
    source,
    frames: 1,
  });
  assert.deepEqual([info.width, info.height], [32767, 1]);
});

test('an enlarged SVG sized in millimetres keeps the lengths inside it', async () => {
  const decoder = new SharpDecoder();
  const at = 'xmlns="http://www.w3.org/2000/svg" width="10mm" height="10mm"';
  await Promise.all(
    [
      `<svg ${at}><rect width="5mm" height="10mm"/></svg>`,
      `<svg ${at}><rect width="14.173" height="28.346"/></svg>`,
      `<svg ${at} viewBox="0 0 72 72"><rect width=".5in" height="72pt"/></svg>`,
    ].map(async (text) => {
      const svg = Buffer.from(text);
      const source = await decoder.inspect(svg, limits);
      const { data, info } = await decoder.render(
        svg,
        { width: 500, height: 500 },
        { limits, source, frames: 1 },
      );
      const row = data.subarray(0, info.width * 4);
      const covered = row.filter((v, i) => i % 4 === 3 && v > 127).length;
      const share = covered / info.width;
      assert.ok(Math.abs(share - 0.5) < 0.01, `${text}: ${share}`);
    }),
  );
});

test('an SVG with fractional sides at its own size is what Sharp draws', async () => {
  const decoder = new SharpDecoder();
  await Promise.all(
    [
      'viewBox="0 0 300.4 100.4"',
      'viewBox="0 0 100.4 50.4"',
      'width="50mm" height="70mm" viewBox="0 0 50 70"',
    ].map(async (root) => {
      const svg = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" ${root}><path d="M1 1 20 9M3 7H19" stroke="#000" stroke-width=".7"/></svg>`,
      );
      const source = await decoder.inspect(svg, limits);
      const expected = await sharp(svg)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const own = {
        width: Math.ceil(source.width),
        height: Math.ceil(source.height),
      };
      for (const box of [own, { width: 5, height: 5 }]) {
        const { data, info } = await decoder.render(svg, box, {
          limits,
          source,
          frames: 1,
        });
        assert.deepEqual(
          [info.width, info.height],
          [expected.info.width, expected.info.height],
          root,
        );
        assert.ok(data.equals(expected.data), root);
      }
    }),
  );
});

test('an enlarged SVG with one side in millimetres and one in pixels keeps its proportions', async () => {
  const decoder = new SharpDecoder();
  await Promise.all(
    ['width="10mm" height="300"', 'width="300" height="10mm"'].map(
      async (size) => {
        const svg = Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" ${size}><rect width="100%" height="100%"/></svg>`,
        );
        const source = await decoder.inspect(svg, limits);
        const box = { width: source.width * 10, height: source.height * 10 };
        const { info } = await decoder.render(svg, box, {
          limits,
          source,
          frames: 1,
        });
        const ratio = info.width / info.height / (source.width / source.height);
        assert.ok(
          Math.abs(ratio - 1) < 0.02,
          `${size}: ${info.width}×${info.height}`,
        );
      },
    ),
  );
});

test('an enlarged SVG with fractional sides fits a low input limit', async () => {
  const decoder = new SharpDecoder();
  const low = { ...limits, inputPixels: 740_712 };
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41.36 56.13"><rect width="41" height="56"/></svg>',
  );
  const source = await decoder.inspect(svg, low);
  const { info } = await decoder.render(
    svg,
    { width: 739, height: 1003 },
    { limits: low, source, frames: 1 },
  );
  assert.ok(info.width * info.height <= low.inputPixels);
  assert.ok(info.width >= 735, String(info.width));
});

test('an enlarged SVG is what Sharp draws at a higher density, whatever its markup', async () => {
  const decoder = new SharpDecoder();
  const at = 'xmlns="http://www.w3.org/2000/svg"';
  const box = 'width="50" height="40" viewBox="0 0 50 40"';
  const art =
    '<rect width="60%" height="60%" fill="#d33"/><circle cx="30" cy="20" r="12.5" stroke="green" stroke-width="3" fill="none"/>';
  await Promise.all(
    [
      `<svg ${at} width="50" height="40">${art}</svg>`,
      `<svg ${at} ${box}>${art}</svg>`,
      `<svg ${at} width="50" height="40" viewBox="-10-10 50 40">${art}</svg>`,
      `<svg ${at} width="50" height="40" viewBox="0 0 80 30" preserveAspectRatio="xMinYMin slice">${art}</svg>`,
      `<!DOCTYPE svg [<!ENTITY w "50"><!ENTITY i "<svg width='9' height='9'/>">]><svg ${at} width="&w;" height="40" viewBox="0 0 &w; 40">${art}&i;</svg>`,
      `<svg ${at} ${box}><style>svg{opacity:.5}svg[width="50"] rect{fill:#00f}</style>${art}</svg>`,
      `<svg ${at} ${box} clip-path="url(#c)"><clipPath id="c"><rect width="25" height="20"/></clipPath>${art}</svg>`,
      `<!--${'x'.repeat(9_000_000)}--><svg ${at} ${box}>${art}</svg>`,
      `<svg ${at} ${box}><desc><![CDATA[${'<!--'.repeat(150_000)}]]></desc>${art}</svg>`,
    ].map(async (text) => {
      const svg = Buffer.from(text);
      const source = await decoder.inspect(svg, limits);
      const { data, info } = await decoder.render(
        svg,
        { width: 300, height: 240 },
        { limits, source, frames: 1 },
      );
      const message = text.slice(-400);
      assert.deepEqual([info.width, info.height], [300, 240], message);
      const expected = await sharp(svg, { density: 72 * 6 })
        .raw()
        .toBuffer();
      assert.ok(data.equals(expected), message);
    }),
  );
});

test('an SVG over the side limit of the renderer keeps its lengths in inches', async () => {
  const decoder = new SharpDecoder();
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="500in" height="1in"><rect width="500in" height="1in"/></svg>',
  );
  const source = await decoder.inspect(svg, limits);
  const { data, info } = await decoder.render(svg, source, {
    limits,
    source,
    frames: 1,
  });
  assert.ok(info.width <= 32767 && info.width > 32000, String(info.width));
  // The last pixel can be covered in part, but the drawing reaches it.
  assert.ok((data.at(-1) ?? 0) > 150, String(data.at(-1)));
});

test('render refuses a source without a raster pixel on a side with RESIZE_SVG_DIMENSIONS_UNSUPPORTED', async () => {
  const svg = sizedSvg(1, 100000);
  await assert.rejects(
    new SharpDecoder().render(
      svg,
      { width: 1, height: 100000 },
      {
        limits,
        source: {
          format: 'svg',
          contentType: 'image/svg+xml',
          width: 1,
          height: 100000,
          vector: true,
        },
        frames: 1,
      },
    ),
    nonRetryable('RESIZE_SVG_DIMENSIONS_UNSUPPORTED'),
  );
});

test('render with an aborted signal starts no process and fails as an aborted render', async () => {
  const decoder = new SharpDecoder();
  const source = await decoder.inspect(smallSvg, limits);
  const spawn = mock.method(childProcess, 'spawn');
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    decoder.render(
      smallSvg,
      { width: 20, height: 10 },
      { limits, source, frames: 1, signal: aborted.signal },
    ),
    (err) => {
      assert.ok(ResizeError.isResizeError(err));
      assert.equal(err.code, 'RESIZE_SVG_RENDER_FAILED');
      assert.match((err as Error).message, /aborted before it started/);
      return true;
    },
  );
  assert.equal(spawn.mock.callCount(), 0);
});

test('svgRasterSize renders whole pixels on both sides, at or above the requested scale', () => {
  const opts = { pixelBudget: 50_000_000 };
  for (const [width, height, largestScale, expected] of [
    [300, 200, 1, [300, 200]],
    [300, 200, 1000 / 300, [1002, 668]],
    // Never below the natural size.
    [1200, 630, 100 / 1200, [1200, 630]],
    [401, 309, 0.25, [401, 309]],
    [595.28, 841.89, 0.25, [595, 842]],
    [1000, 0.5, 0.1, [1000, 1]],
  ] as const) {
    const size = svgRasterSize(width, height, { ...opts, largestScale });
    assert.deepEqual(
      [size?.width, size?.height],
      expected,
      `${width}×${height} × ${largestScale}`,
    );
  }
});

test('svgRasterSize draws little more than asked for, whatever the proportions', () => {
  for (const [width, height, side, expected] of [
    [3001, 2000, 3010, [3010, 2006]],
    [2000, 3001, 3010, [2006, 3010]],
    [101, 57, 360, [365, 206]],
    // No size up to a quarter larger is whole on both sides.
    [3001, 3000, 3600, [3600, 3599]],
    [101, 100, 110, [110, 109]],
  ] as const) {
    const size = svgRasterSize(width, height, {
      pixelBudget: 50_000_000,
      largestScale: side / Math.max(width, height),
    });
    assert.deepEqual(
      [size?.width, size?.height],
      expected,
      `${width}×${height} to ${side}`,
    );
  }
});

test('svgRasterSize stays within the pixel budget and the renderer side limit', () => {
  for (const [width, height, pixelBudget, largestScale] of [
    [10, 11, 150, 2],
    [10, 10, 213, 3],
    [10, 10, 100, 1],
    [10.4, 10.4, 841, 3],
    [10.4, 10.4, 420, 3],
    [40000, 100, 50_000_000, 2],
  ]) {
    const size = svgRasterSize(width, height, { pixelBudget, largestScale });
    assert.ok(size);
    assert.ok(
      size.width * size.height <= pixelBudget &&
        Math.max(size.width, size.height) <= 32767,
      `${width}×${height}: ${size.width}×${size.height}`,
    );
  }
});
