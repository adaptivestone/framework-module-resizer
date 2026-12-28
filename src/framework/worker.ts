// The framework's worker entry (the `ResizeWorker` CLI command runs it). It adds what the core
// worker leaves to the host: the `worker.enabled` switch and Sharp tuning from `worker` in
// src/config/resize.ts (process-wide: whatever files the process's Resizers read), graceful
// shutdown on SIGTERM/SIGINT, bounded by `worker.stopGraceMs` when it is set, and the app logger.
import { ResizeConfigError, ResizeSetupError } from '../errors.ts';
import { logNeverThrow } from '../helpers/log.ts';
import { listResizers } from '../resizer.ts';
import { runWorker } from '../worker.ts';
import { getApp } from './app.ts';
import { getProcessConfig } from './config.ts';

/**
 * Run the worker for `queue`: one name or a list of them (default 'default'), checked and
 * de-duplicated by runWorker. Resolves true after a run, and false when this process consumes
 * nothing, because the worker is disabled or no Resizer has a task queue.
 */
export async function runResizeWorker(
  opts: { queue?: string | readonly string[] } = {},
): Promise<boolean> {
  // Removed with the CLI's --config: a JS caller passing it gets the fix, not a silent default.
  if (Object.hasOwn(opts, 'configName')) {
    throw new ResizeConfigError(
      'resize worker: `configName` (the old `--config`) is removed — the worker reads `worker` and `queues` from src/config/resize.ts',
      { code: 'RESIZE_CONFIG_REMOVED_KEY' },
    );
  }
  const app = getApp();
  const { worker } = getProcessConfig();
  if (worker.enabled === false) {
    logNeverThrow(
      app.logger,
      'resize worker disabled — this process consumes no tasks; set worker: { enabled: true } in src/config/resize.ts (or its resize.<NODE_ENV>.ts override) to run it',
      undefined,
      'warn',
    );
    return false;
  }
  // The core worker rejects an empty registry too; this message names the framework fix.
  if (listResizers().length === 0) {
    throw new ResizeSetupError(
      'resize worker: no Resizer constructed in the worker process — src/commands/ResizeWorker.ts must import src/resizer.ts (delete it and re-run npx --no -- resize-scaffold)',
      { code: 'RESIZE_NO_RESIZER' },
    );
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  try {
    return await runWorker({
      ...(opts.queue === undefined ? {} : { queue: opts.queue }),
      signal: controller.signal,
      logger: app.logger,
      sharp: { concurrency: worker.sharpConcurrency, cache: worker.sharpCache },
      ...(worker.stopGraceMs === undefined
        ? {}
        : { stopGraceMs: worker.stopGraceMs }),
    });
  } finally {
    process.removeListener('SIGTERM', abort);
    process.removeListener('SIGINT', abort);
  }
}
