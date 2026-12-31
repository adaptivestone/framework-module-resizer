// What a Resizer did, as `info` lines on its logger: a summary a minute of its reads, uploads, stored
// variants and claims, and one line at once for each task outcome and each failed variant.
import type { LeasedTask, TaskEvent } from './contracts/taskQueue.ts';
import { codeText, isModuleError, logNeverThrow } from './helpers/log.ts';
import type { ResizeLogger } from './types.d.ts';

const WINDOW_MS = 60_000;

const noCounts = () => ({
  reads: { ready: 0, suppressed: 0, failed: 0 },
  uploads: 0,
  uploadBytes: 0,
  rejected: 0,
  variants: 0,
  variantBytes: 0,
  claims: 0,
  claimWaitMs: 0,
});

const list = (parts: (string | false)[]) => parts.filter(Boolean).join(', ');

/** The code of a module error: another library's says nothing here. */
function codePart(error: unknown): string {
  const code = isModuleError(error) ? codeText(error) : 'none';
  return code === 'none' ? '' : `, code ${code}`;
}

export class Metrics {
  readonly #resizer: string;
  readonly #logger: ResizeLogger;
  // The open window. Its first event starts the timer, so none runs while nothing happens.
  #counts = noCounts();
  #start = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(resizer: string, logger: ResizeLogger) {
    this.#resizer = resizer;
    this.#logger = logger;
  }

  read(outcome: 'ready' | 'suppressed' | 'failed'): void {
    this.#window().reads[outcome] += 1;
  }

  uploadStored(bytes: number): void {
    const counts = this.#window();
    counts.uploads += 1;
    counts.uploadBytes += bytes;
  }

  uploadRejected(): void {
    this.#window().rejected += 1;
  }

  variantStored(bytes: number): void {
    const counts = this.#window();
    counts.variants += 1;
    counts.variantBytes += bytes;
  }

  variantFailed(variant: {
    identity: string;
    mediaId: string;
    pipeline: string;
    format: string;
    ms: number;
    error?: unknown;
  }): void {
    const { identity, mediaId, pipeline, format, ms, error } = variant;
    this.#write(
      `resize: variant ${identity} of media ${mediaId} failed in ${Math.round(ms)} ms (Resizer '${this.#resizer}', pipeline '${pipeline}', format '${format}'${codePart(error)})`,
    );
  }

  claimed(waitMs: number): void {
    const counts = this.#window();
    counts.claims += 1;
    counts.claimWaitMs += waitMs;
  }

  /** `queue`: the one consumed. `rendered`: how many variants a completed task made. */
  taskEnded(
    event: TaskEvent,
    task: LeasedTask,
    run: { queue: string; ms: number; error?: unknown; rendered?: unknown },
  ): void {
    const { queue, ms, error, rendered } = run;
    const outcome = event === 'deadLettered' ? 'dead' : event;
    const all = task.previews.length;
    const variants =
      typeof rendered === 'number' && rendered !== all
        ? `${rendered} of ${all}`
        : all;
    this.#write(
      `resize: task ${task.taskId} of media ${task.mediaId} ${outcome} in ${Math.round(ms)} ms (Resizer '${this.#resizer}', queue '${queue}', pipeline '${task.pipeline}', attempt ${task.attempts}, variants ${variants}${codePart(error)})`,
    );
  }

  /** Writes the summary of the open window now, and closes it. */
  flush(): void {
    if (this.#timer === undefined) {
      return;
    }
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const { reads, uploads, rejected, variants, claims, ...sums } =
      this.#counts;
    this.#counts = noCounts();
    const seconds = Math.max(1, Math.round((Date.now() - this.#start) / 1000));
    const allReads = reads.ready + reads.suppressed + reads.failed;
    const outcomes = Object.entries(reads).map(
      ([outcome, n]) => n > 0 && `${outcome} ${n}`,
    );
    const stored = [
      uploads > 0 && `${sums.uploadBytes} bytes`,
      rejected > 0 && `rejected ${rejected}`,
    ];
    const idle = Math.round(sums.claimWaitMs / claims);
    const sections = [
      allReads > 0 && `reads ${allReads} (${list(outcomes)})`,
      uploads + rejected > 0 &&
        `uploads ${uploads + rejected} (${list(stored)})`,
      variants > 0 && `variants ${variants} (${sums.variantBytes} bytes)`,
      claims > 0 && `claims ${claims} (average idle time ${idle} ms)`,
    ];
    this.#write(
      `resize: Resizer '${this.#resizer}' over ${seconds} s: ${list(sections)}`,
    );
  }

  #window() {
    if (this.#timer === undefined) {
      this.#start = Date.now();
      this.#timer = setTimeout(() => this.flush(), WINDOW_MS);
      this.#timer.unref(); // the window does not keep the process alive
    }
    return this.#counts;
  }

  #write(line: string): void {
    logNeverThrow(this.#logger, line, undefined, 'info');
  }
}
