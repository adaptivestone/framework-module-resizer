import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import type { LeasedTask } from './contracts/taskQueue.ts';
import { ResizeError } from './errors.ts';
import { Metrics } from './metrics.ts';
import { recordedMetrics } from './testHelpers/fakes.ts';

const task = (variants = 1): LeasedTask => ({
  taskId: 't1',
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'photo',
  attempts: 2,
  previews: Array.from({ length: variants }, (_, i) => ({
    profile: `p${i}`,
    sizeKey: `@p${i}`,
    format: 'webp',
    recipe: 'r',
    sourceRevision: 's',
    generation: '0:0',
  })),
});
const run = { queue: 'bulk', ms: 1234.4 };
const failedVariant = {
  identity: 'photo|card|webp',
  mediaId: 'm1',
  pipeline: 'photo',
  format: 'webp',
  ms: 39.6,
};

describe('the summary line', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  test('one line sums a window of 60 s, and only when something was counted', () => {
    const { metrics, lines } = recordedMetrics();
    for (let i = 0; i < 50; i += 1) {
      metrics.read('ready');
    }
    mock.timers.tick(59_999);
    assert.deepEqual(lines, []);
    mock.timers.tick(1);
    assert.deepEqual(lines, [
      "resize: Resizer 'default' over 60 s: reads 50 (ready 50)",
    ]);
    mock.timers.tick(600_000);
    assert.equal(lines.length, 1);
  });

  test('its sections have a fixed order', () => {
    const { metrics, lines } = recordedMetrics();
    metrics.claimed(10);
    metrics.claimed(30);
    metrics.variantStored(100);
    metrics.variantStored(200);
    metrics.uploadRejected();
    metrics.uploadStored(100);
    metrics.uploadStored(50);
    metrics.read('failed');
    metrics.read('suppressed');
    metrics.read('ready');
    metrics.read('failed');
    mock.timers.tick(60_000);
    assert.deepEqual(lines, [
      "resize: Resizer 'default' over 60 s: reads 4 (ready 1, suppressed 1, failed 2), uploads 3 (150 bytes, rejected 1), variants 2 (300 bytes), claims 2 (average idle time 20 ms)",
    ]);
  });

  test('uploads without a refused or without a stored one', () => {
    const { metrics, lines } = recordedMetrics();
    metrics.uploadStored(7);
    metrics.flush();
    metrics.uploadRejected();
    metrics.flush();
    assert.deepEqual(lines, [
      "resize: Resizer 'default' over 1 s: uploads 1 (7 bytes)",
      "resize: Resizer 'default' over 1 s: uploads 1 (rejected 1)",
    ]);
  });

  test('flush() writes the open window and closes it', () => {
    const { metrics, lines } = recordedMetrics();
    metrics.flush();
    assert.deepEqual(lines, []);
    metrics.read('ready');
    mock.timers.tick(30_000);
    metrics.flush();
    assert.deepEqual(lines, [
      "resize: Resizer 'default' over 30 s: reads 1 (ready 1)",
    ]);
    // The timer of the window went with it.
    mock.timers.tick(60_000);
    metrics.flush();
    assert.equal(lines.length, 1);
    // The next event opens a new window, which starts with it.
    metrics.read('failed');
    metrics.flush();
    mock.timers.tick(60_000);
    assert.deepEqual(lines.slice(1), [
      "resize: Resizer 'default' over 1 s: reads 1 (failed 1)",
    ]);
  });

  test('a logger whose info throws does not throw out of the timer or a task', (t) => {
    const fallback = t.mock.method(console, 'info', () => {});
    const metrics = new Metrics('default', {
      info() {
        throw new Error('logger down');
      },
      warn() {},
      error() {},
    });
    metrics.read('ready');
    mock.timers.tick(60_000);
    metrics.taskEnded('completed', task(), run);
    assert.equal(fallback.mock.callCount(), 2);
  });
});

test('a task outcome and a failed variant are one line each, at once, and are not summed', () => {
  const { metrics, lines } = recordedMetrics();
  const error = new ResizeError('x', { code: 'HOST_X' });
  metrics.taskEnded('completed', task(3), run);
  metrics.taskEnded('failed', task(), { ...run, error: new Error('x') });
  metrics.taskEnded('deadLettered', task(), { ...run, error });
  metrics.variantFailed(failedVariant);
  metrics.variantFailed({ ...failedVariant, error });
  assert.deepEqual(lines, [
    "resize: task t1 of media m1 completed in 1234 ms (Resizer 'default', queue 'bulk', pipeline 'photo', attempt 2, variants 3)",
    "resize: task t1 of media m1 failed in 1234 ms (Resizer 'default', queue 'bulk', pipeline 'photo', attempt 2, variants 1)",
    "resize: task t1 of media m1 dead in 1234 ms (Resizer 'default', queue 'bulk', pipeline 'photo', attempt 2, variants 1, code HOST_X)",
    "resize: variant photo|card|webp of media m1 failed in 40 ms (Resizer 'default', pipeline 'photo', format 'webp')",
    "resize: variant photo|card|webp of media m1 failed in 40 ms (Resizer 'default', pipeline 'photo', format 'webp', code HOST_X)",
  ]);
  metrics.flush();
  assert.equal(lines.length, 5);
});

test('a completed task says how many variants it rendered, unless it rendered all', () => {
  const { metrics, lines } = recordedMetrics();
  for (const rendered of [5, 0, 9, undefined, '5']) {
    metrics.taskEnded('completed', task(9), { ...run, rendered });
  }
  assert.deepEqual(
    lines.map((line) => /variants (.*)\)$/.exec(line)?.[1]),
    ['5 of 9', '0 of 9', '9', '9', '9'],
  );
});

test('a code that is not one token, or cannot be read, is left out', () => {
  const { metrics, lines } = recordedMetrics();
  const no = () => {
    throw new Error('no');
  };
  const traps = {
    get: no,
    has: no,
    getPrototypeOf: no,
    ownKeys: no,
    getOwnPropertyDescriptor: no,
  };
  for (const error of [
    new ResizeError('x', { code: 'A\nresize: task forged' }),
    Object.defineProperty(new ResizeError('x'), 'code', { get: no }),
    new Proxy({}, traps),
  ]) {
    metrics.variantFailed({ ...failedVariant, error });
    assert.match(lines.pop() ?? '', /, format 'webp'\)$/);
  }
});

test("the window's timer does not keep a process alive", () => {
  const url = new URL('./metrics.ts', import.meta.url).href;
  const script = `import { Metrics } from ${JSON.stringify(url)};
new Metrics('default', console).read('ready');`;
  // A ref'd timer would hold the process for 60 s. Half of that is the limit: a loaded machine can
  // take more than 5 s to start a Node process.
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--input-type=module', '-e', script],
    { timeout: 30_000, encoding: 'utf8' },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
});
