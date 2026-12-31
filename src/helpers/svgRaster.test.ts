// SVG rasterization in a child process: output, hard time limit, abort, failures.
import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, mock, type TestContext, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { ResizeMediaError, ResizeSetupError } from '../errors.ts';
import { measureSvg, rasterizeSvg, svgRasterChildPath } from './svgRaster.ts';

const realSpawn = childProcess.spawn;

const isUnavailable = (err: unknown) =>
  err instanceof ResizeSetupError &&
  err.code === 'RESIZE_SVG_RENDER_UNAVAILABLE' &&
  err.retryable === true &&
  /child process/.test(err.message) &&
  /svgRasterChild/.test(err.message);

// Turbulence-filtered rects: librsvg draws them one by one, inside one native call that sharp's
// `.timeout()` cannot interrupt. Six take seconds.
const turbulence = (rects: number) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><filter id="f" x="0" y="0" width="1" height="1"><feTurbulence baseFrequency="0.02" numOctaves="10"/></filter>${'<rect width="100%" height="100%" filter="url(#f)"/>'.repeat(rects)}</svg>`,
  );
const heavySvg = turbulence(6);

const redSvg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="red"/></svg>',
);

const options = { limitInputPixels: 268402689, timeoutMs: 10_000 };

/** True while a process with `pid` exists (signal 0 only checks). */
function isRunning(pid: number | undefined): boolean {
  if (pid === undefined) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnSpy() {
  return mock.method(childProcess, 'spawn');
}

/** Starts a node process that runs `code` instead of the child script. */
function childRuns(code: string) {
  mock.method(
    childProcess,
    'spawn',
    (command: string, _args: string[], spawnOptions: object) =>
      realSpawn(command, ['--eval', code], spawnOptions),
  );
}

afterEach(() => {
  mock.restoreAll();
});

/** NODE_OPTIONS is inherited on purpose: Yarn PnP and loaders need it. */
async function usePreload(t: TestContext, code: string) {
  const dir = await mkdtemp(join(tmpdir(), 'resize-preload-'));
  const preload = join(dir, 'pre.cjs');
  await writeFile(preload, code);
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require "${preload}"`;
  t.after(async () => {
    if (previous === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = previous;
    }
    await rm(dir, { recursive: true, force: true });
  });
}

describe('rasterizeSvg', () => {
  test('renders a PNG at the requested size', async () => {
    const png = await rasterizeSvg(redSvg, {
      ...options,
      width: 60,
      height: 40,
    });
    const meta = await sharp(png).metadata();
    assert.equal(meta.format, 'png');
    assert.deepEqual([meta.width, meta.height], [60, 40]);
  });

  test('runs node itself, without a shell, with its stdout discarded', async () => {
    const spawn = spawnSpy();
    await rasterizeSvg(redSvg, { ...options, width: 30, height: 20 });
    assert.equal(spawn.mock.callCount(), 1);
    const [command, , spawnOptions] = spawn.mock.calls[0].arguments as [
      string,
      string[],
      { shell?: unknown; stdio?: unknown[] } | undefined,
    ];
    assert.equal(command, process.execPath);
    assert.ok(!spawnOptions?.shell);
    assert.equal(spawnOptions?.stdio?.[1], 'ignore');
  });

  test('a preload that prints to stdout and sets a timer changes nothing', async (t) => {
    // The PNG travels on its own pipe, so whatever a preload prints cannot reach it.
    await usePreload(
      t,
      "console.log('hello from a preload'); setInterval(() => {}, 1000);",
    );
    const png = await rasterizeSvg(redSvg, {
      ...options,
      timeoutMs: 3000,
      width: 30,
      height: 20,
    });
    assert.deepEqual(
      [(await sharp(png).metadata()).width, png.length > 0],
      [30, true],
    );
  });

  test('a spawn that throws (permission model) is RESIZE_SVG_RENDER_UNAVAILABLE', async () => {
    const denied = Object.assign(new Error('Access to this API is denied'), {
      code: 'ERR_ACCESS_DENIED',
    });
    mock.method(childProcess, 'spawn', () => {
      throw denied;
    });
    await assert.rejects(
      () => rasterizeSvg(redSvg, { ...options, width: 30, height: 20 }),
      (err: unknown) => isUnavailable(err) && (err as Error).cause === denied,
    );
  });

  test('a process that cannot start (ENOENT) is RESIZE_SVG_RENDER_UNAVAILABLE', async () => {
    mock.method(
      childProcess,
      'spawn',
      (_command: string, args: string[], spawnOptions: object) =>
        realSpawn('/nonexistent/node-binary', args, spawnOptions),
    );
    await assert.rejects(
      () => rasterizeSvg(redSvg, { ...options, width: 30, height: 20 }),
      isUnavailable,
    );
  });

  test('no free file descriptor (EMFILE) is RESIZE_SVG_RENDER_UNAVAILABLE', async () => {
    // Node returns such a child without any pipe, and emits the error later.
    mock.method(childProcess, 'spawn', () => {
      const child = new EventEmitter();
      setImmediate(() => child.emit('error', new Error('spawn EMFILE')));
      return child;
    });
    await assert.rejects(
      () => rasterizeSvg(redSvg, { ...options, width: 30, height: 20 }),
      isUnavailable,
    );
  });

  test('a missing child script is RESIZE_SVG_RENDER_UNAVAILABLE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resize-nochild-'));
    try {
      assert.throws(
        () => svgRasterChildPath(pathToFileURL(join(dir, 'svgRaster.js')).href),
        isUnavailable,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    // Next to this module, the child script is found (a .ts sibling under type stripping).
    assert.match(svgRasterChildPath(), /svgRasterChild\.ts$/);
  });

  test('a render over the time limit is killed and fails with RESIZE_SVG_RENDER_TIMEOUT', {
    timeout: 8000,
  }, async () => {
    const spawn = spawnSpy();
    const started = Date.now();
    await assert.rejects(
      () =>
        rasterizeSvg(heavySvg, {
          ...options,
          width: 1000,
          height: 1000,
          timeoutMs: 300,
        }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_RENDER_TIMEOUT' &&
        err.retryable === false,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `settled after ${elapsed} ms`);
    const child = spawn.mock.calls[0].result as ChildProcess;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(isRunning(child.pid), false);
  });

  test('the time limit also holds when a preload leaves a process behind', {
    timeout: 8000,
  }, async (t) => {
    // It holds the pipes of the child open for longer than the child lives.
    await usePreload(
      t,
      "require('node:child_process').spawn(process.execPath, ['--eval', 'setTimeout(() => {}, 5000)'], { env: {}, stdio: 'inherit' }).unref();",
    );
    const started = Date.now();
    await assert.rejects(
      rasterizeSvg(redSvg, {
        ...options,
        width: 30,
        height: 20,
        timeoutMs: 1000,
      }),
      { code: 'RESIZE_SVG_RENDER_TIMEOUT' },
    );
    assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
  });

  test('an abort signal kills the render', { timeout: 8000 }, async () => {
    const spawn = spawnSpy();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('lease lost')), 300);
    await assert.rejects(
      () =>
        rasterizeSvg(heavySvg, {
          ...options,
          width: 1000,
          height: 1000,
          signal: controller.signal,
        }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_RENDER_FAILED' &&
        /abort/i.test(err.message),
    );
    const child = spawn.mock.calls[0].result as ChildProcess;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(isRunning(child.pid), false);
  });

  test('a render whose parent is gone ends itself', async (t) => {
    // Nobody kills this process: its own limit, 5 s over the parent's, comes after 0.3 s here.
    const child = childProcess.spawn(
      process.execPath,
      [
        svgRasterChildPath(),
        JSON.stringify({
          width: 1000,
          height: 1000,
          density: 72,
          limitInputPixels: options.limitInputPixels,
          timeoutMs: -4700,
        }),
      ],
      { stdio: ['pipe', 'ignore', 'ignore', 'ignore'] },
    );
    t.after(() => child.kill('SIGKILL'));
    child.stdin?.end(turbulence(200));
    await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  });

  test('an already aborted signal starts no process', async () => {
    const spawn = spawnSpy();
    await assert.rejects(
      () =>
        rasterizeSvg(redSvg, {
          ...options,
          width: 30,
          height: 20,
          signal: AbortSignal.abort(),
        }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_RENDER_FAILED',
    );
    assert.equal(spawn.mock.callCount(), 0);
  });

  test('a render error fails with RESIZE_SVG_RENDER_FAILED and the end of stderr', async () => {
    await assert.rejects(
      () =>
        rasterizeSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"'), {
          ...options,
          width: 30,
          height: 20,
        }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_RENDER_FAILED' &&
        /exit code 1/.test(err.message) &&
        /svg|xml|input|unsupported/i.test(err.message),
    );
  });

  test('the raster obeys limitInputPixels', async () => {
    await assert.rejects(
      () =>
        rasterizeSvg(redSvg, {
          ...options,
          width: 30,
          height: 20,
          limitInputPixels: 100,
        }),
      (err: unknown) =>
        err instanceof ResizeMediaError &&
        err.code === 'RESIZE_SVG_RENDER_FAILED' &&
        /pixel limit/i.test(err.message),
    );
  });
});

describe('measureSvg', () => {
  // The size of this SVG is that of what it draws: a million copies of a path, in 3 KB.
  const uses = (id: number) => `<use href="#l${id}" x="1"/>`.repeat(10);
  const nestedSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg"><defs><path id="l0" d="M0 0${'L9 7L3 8'.repeat(200)}"/>${[0, 1, 2, 3, 4, 5].map((id) => `<g id="l${id + 1}">${uses(id)}</g>`).join('')}</defs><use href="#l6"/></svg>`,
  );

  test('gives the size in whole pixels, and the natural one', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="99.6" height="50"/>';
    const { width, height, natural } = await measureSvg(
      Buffer.from(svg),
      options,
    );
    assert.deepEqual([width, height, natural.height], [100, 50, 50]);
    assert.ok(Math.abs(natural.width - 99.6) < 0.01, String(natural.width));
  });

  test('an SVG that takes long to measure is stopped at the time limit', {
    timeout: 8000,
  }, async () => {
    const spawn = spawnSpy();
    await assert.rejects(
      measureSvg(nestedSvg, { ...options, timeoutMs: 300 }),
      {
        code: 'RESIZE_SVG_RENDER_TIMEOUT',
        retryable: false,
      },
    );
    const child = spawn.mock.calls[0].result as ChildProcess;
    assert.equal(isRunning(child.pid), false);
  });

  test('an SVG that crashes the process is an error here', async () => {
    childRuns("process.kill(process.pid, 'SIGSEGV')");
    await assert.rejects(measureSvg(redSvg, options), {
      code: 'RESIZE_SVG_RENDER_FAILED',
      message: /signal SIGSEGV/,
    });
  });

  test('a process that ends before it has read the SVG is an error here', async () => {
    childRuns('process.exit(1)');
    // More than a pipe holds, so that the write meets the closed pipe.
    const svg = Buffer.concat([redSvg, Buffer.alloc(4_000_000, ' ')]);
    await assert.rejects(measureSvg(svg, options), {
      code: 'RESIZE_SVG_RENDER_FAILED',
      message: /exit code 1/,
    });
  });

  test('a process that ends without an answer is an error here', async () => {
    childRuns('process.exit(0)');
    await assert.rejects(measureSvg(redSvg, options), {
      code: 'RESIZE_SVG_RENDER_FAILED',
      message: /no answer/,
    });
  });

  test("rejects with Sharp's own error for bytes that it cannot read", async () => {
    await assert.rejects(measureSvg(Buffer.from('<html>'), options), {
      name: 'Error',
      message: 'Input buffer contains unsupported image format',
    });
  });

  test('at most four processes run at once, and an error gives its place back', async () => {
    let running = 0;
    let most = 0;
    mock.method(
      childProcess,
      'spawn',
      (command: string, args: string[], spawnOptions: object) => {
        const child = realSpawn(command, args, spawnOptions);
        most = Math.max(most, ++running);
        child.once('exit', () => running--);
        return child;
      },
    );
    const bodies = [redSvg, Buffer.from('<x'), Buffer.from('<x'), redSvg];
    const results = await Promise.allSettled(
      [...bodies, ...bodies, redSvg].map((svg) => measureSvg(svg, options)),
    );
    assert.equal(most, 4);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
  });
});
