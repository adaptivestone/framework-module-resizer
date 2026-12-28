// How a real worker process stops. It has a file of its own because it waits out a real 5 s: at the
// end of src/worker.test.ts, the last file of a run, the whole suite waited for it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

async function signalledProcess(file: string, marker: string) {
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--import',
      fileURLToPath(new URL('./testHelpers/noAws.ts', import.meta.url)),
      fileURLToPath(new URL(file, import.meta.url)),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  let signalledAt = 0;
  const exited = Promise.withResolvers<{
    code: number | null;
    elapsed: number;
  }>();
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    if (!signalledAt && stdout.includes(marker)) {
      signalledAt = performance.now();
      child.kill('SIGTERM');
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.once('error', exited.reject);
  child.once('exit', (code) => {
    exited.resolve({ code, elapsed: performance.now() - signalledAt });
  });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    exited.reject(
      new Error(`worker process did not exit: ${stdout} ${stderr}`),
    );
  }, 40_000);
  try {
    const result = await exited.promise;
    assert.ok(signalledAt, `${stdout} ${stderr}`);
    return { ...result, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  }
}

// Side by side: each waits for a deadline of its own.
describe('a real worker process after SIGTERM', { concurrency: true }, () => {
  test('with a hung observer it waits the default 5 s, logs its stop, flushes and exits', {
    timeout: 45_000,
  }, async () => {
    const result = await signalledProcess(
      './testHelpers/hungObserverWorker.ts',
      'the tap is hanging',
    );
    assert.equal(result.code, 0, result.stderr);
    // The only proof of the wait itself: other tests of it pass a shorter one.
    assert.ok(
      result.elapsed > 4500 && result.elapsed < 15_000,
      `${result.elapsed} ms`,
    );
    assert.match(result.stdout, /observers.*did not settle/);
    assert.match(result.stdout, /waits 5000 ms at most/);
    assert.match(result.stdout, /resize worker stopped/);
    assert.match(result.stdout, /runWorker returned/);
  });

  test('with a stalled step it detaches it and exits at its deadline without late I/O', {
    timeout: 45_000,
  }, async () => {
    const result = await signalledProcess(
      './testHelpers/stalledStepWorker.ts',
      'the step is stalled',
    );
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.elapsed < 5000, `${result.elapsed} ms`);
    assert.match(result.stdout, /stop deadline.*detached/);
    assert.match(result.stdout, /resize worker stopped/);
    assert.match(
      result.stdout,
      /runWorker returned; preview uploads 0; commits 0/,
    );
  });
});
