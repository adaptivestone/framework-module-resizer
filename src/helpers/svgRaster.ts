// The size of an SVG, and a PNG of it, from a child process with a hard time limit. librsvg works
// inside one native call that nothing can interrupt: a few KB of markup can hold a libuv thread for
// minutes, or crash the process. The child is killed (SIGKILL) at the deadline or when the caller's
// signal aborts; the parent settles only after the process has exited, so none is left behind.
import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResizeMediaError, ResizeSetupError } from '../errors.ts';

// How much of the child's stderr an error message carries (its end: the actual failure).
const STDERR_TAIL = 2000;

// An upload of an SVG starts a process, of about 60 MB, so many at once take turns.
const MAX_PROCESSES = 4;
let running = 0;
const waiting: (() => void)[] = [];

/** The host cannot start the render process at all: a setup problem, not a media one. */
function unavailable(detail: string, cause?: unknown): ResizeSetupError {
  return new ResizeSetupError(
    `resize: SVG rendering is unavailable: ${detail}. SVG originals are measured and rendered in a child process: the host must allow child processes (under Node's permission model, --allow-child-process) and ship svgRasterChild.js next to svgRaster.js`,
    { code: 'RESIZE_SVG_RENDER_UNAVAILABLE', cause },
  );
}

/**
 * The child script next to `moduleUrl` (this module by default): `src/*.ts` under type stripping
 * (tests), `dist/*.js` once built (hosts). Throws RESIZE_SVG_RENDER_UNAVAILABLE when it is missing.
 */
export function svgRasterChildPath(
  moduleUrl: string = import.meta.url,
): string {
  const path = fileURLToPath(
    new URL(`./svgRasterChild${extname(fileURLToPath(moduleUrl))}`, moduleUrl),
  );
  if (!existsSync(path)) {
    throw unavailable(`the child script ${path} is missing`);
  }
  return path;
}

// Resolved on the first use, not at import: importing the package must not touch the disk.
let childScript: string | undefined;

interface SvgProcessOptions {
  limitInputPixels: number;
  /** Kill the process after this long. */
  timeoutMs: number;
  /** Kill the process when this aborts (the task's lease was lost, the worker stops). */
  signal?: AbortSignal;
}

export interface SvgRasterOptions extends SvgProcessOptions {
  /** The raster's sides. The drawing is scaled to them as a vector. */
  width: number;
  height: number;
  /** The dpi to open the SVG with; default 72. A source sized in mm, in or pt is never denser. */
  density?: number;
}

/** Render `svg` to a lossless PNG of the given size. */
export function rasterizeSvg(
  svg: Buffer,
  { density = 72, ...options }: SvgRasterOptions,
): Promise<Buffer> {
  return inTurn(() => runChild(svg, { density, ...options }));
}

export interface SvgSize {
  /** The size of the header, in whole pixels. */
  width: number;
  height: number;
  /** The size in the markup, which can be fractional. */
  natural: { width: number; height: number };
}

/** The size of `svg`. Rejects with Sharp's message for bytes that Sharp does not read as an SVG. */
export async function measureSvg(
  svg: Buffer,
  options: SvgProcessOptions,
): Promise<SvgSize> {
  const answer = await inTurn(() =>
    runChild(svg, { measure: true, ...options }),
  );
  const { error, ...size } = JSON.parse(answer.toString()) as SvgSize & {
    error?: string;
  };
  if (error !== undefined) {
    throw new Error(error);
  }
  return size;
}

/** Runs `job` once fewer than MAX_PROCESSES others run. */
async function inTurn<T>(job: () => Promise<T>): Promise<T> {
  if (running < MAX_PROCESSES) {
    running++;
  } else {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  try {
    return await job();
  } finally {
    const next = waiting.shift();
    // A waiting job takes over this one's place.
    if (next) {
      next();
    } else {
      running--;
    }
  }
}

function failed(detail: string, cause?: unknown): ResizeMediaError {
  return new ResizeMediaError(`resize: the SVG process failed: ${detail}`, {
    code: 'RESIZE_SVG_RENDER_FAILED',
    cause,
  });
}

/** Runs the child script on `svg` and resolves to what it wrote, after the process has exited. */
function runChild(
  svg: Buffer,
  {
    signal,
    ...args
  }: SvgProcessOptions &
    ({ measure: true } | { width: number; height: number; density: number }),
): Promise<Buffer> {
  const { timeoutMs } = args;
  if (signal?.aborted) {
    return Promise.reject(failed('aborted before it started', signal.reason));
  }

  return new Promise((resolve, reject) => {
    let child: childProcess.ChildProcess;
    try {
      childScript ??= svgRasterChildPath();
      // No shell: the node binary itself, with the child script and its options as arguments.
      // The answer comes back on fd 3, a pipe of its own: stdout is discarded, so nothing a host
      // preload (NODE_OPTIONS --require/--import, inherited on purpose) prints can corrupt it.
      child = childProcess.spawn(
        process.execPath,
        [childScript, JSON.stringify(args)],
        { stdio: ['pipe', 'ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      // Node's permission model throws synchronously without --allow-child-process.
      reject(
        err instanceof ResizeSetupError
          ? err
          : unavailable(
              `the process could not start (${err instanceof Error ? err.message : String(err)})`,
              err,
            ),
      );
      return;
    }
    // Without a free file descriptor (EMFILE) there is no `stdio`, only the error event below.
    const pipe = child.stdio?.[3];
    const answer: Buffer[] = [];
    let stderr = '';
    let killedFor: 'timeout' | 'abort' | undefined;

    const kill = (reason: 'timeout' | 'abort') => {
      if (killedFor === undefined) {
        killedFor = reason;
        child.kill('SIGKILL');
        // 'close' waits for the pipes, and a process that a host preload started can hold them open.
        for (const stream of child.stdio ?? []) {
          stream?.destroy();
        }
      }
    };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    const onAbort = () => kill('abort');
    signal?.addEventListener('abort', onAbort, { once: true });

    // A second call changes nothing.
    const settle = (result: Buffer | Error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (result instanceof Error) {
        reject(result);
      } else {
        resolve(result);
      }
    };

    pipe?.on('data', (chunk: Buffer) => answer.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    // A child that dies early closes its pipes (EPIPE); its exit status reports why.
    child.stdin?.on('error', () => {});
    pipe?.on('error', () => {});
    child.on('error', (err) => {
      // The process could not start at all (ENOENT, EMFILE): 'close' may never follow.
      if (child.pid === undefined) {
        settle(
          unavailable(`the process could not start (${err.message})`, err),
        );
      }
    });
    // 'close' comes after the process has exited and its pipes are drained.
    child.on('close', (code, exitSignal) => {
      if (killedFor === 'timeout') {
        settle(
          new ResizeMediaError(
            `resize: the SVG process exceeded limits.processingTimeoutSeconds (${timeoutMs / 1000}s) and was killed`,
            // The same SVG cannot get faster on a retry.
            { code: 'RESIZE_SVG_RENDER_TIMEOUT', retryable: false },
          ),
        );
        return;
      }
      if (killedFor === 'abort') {
        settle(failed('the abort signal fired; it was killed', signal?.reason));
        return;
      }
      if (code !== 0) {
        const status =
          code === null ? `signal ${exitSignal}` : `exit code ${code}`;
        settle(failed(`${status}: ${stderr.trim() || 'no error output'}`));
        return;
      }
      // Such as when a preload of the host ends the process.
      settle(answer.length === 0 ? failed('no answer') : Buffer.concat(answer));
    });

    child.stdin?.end(svg);
  });
}
