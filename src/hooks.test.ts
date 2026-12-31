import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { LeasedTask } from './drivers.ts';
import { HookBus } from './hooks.ts';
import type { Preview } from './index.ts';
import type { ResizeLogger } from './types.d.ts';

const task: LeasedTask = {
  taskId: '1',
  resizer: 'photos',
  mediaId: 'm',
  queue: 'default',
  pipeline: 'default',
  attempts: 1,
  previews: [],
};
const preview: Preview = {
  storageRef: 'thumb',
  sizeKey: '@thumb',
  format: 'webp',
  contentType: 'image/webp',
};

// A logger whose error() calls go to `errors`.
function recorder(): { errors: unknown[][]; logger: ResizeLogger } {
  const errors: unknown[][] = [];
  const logger: ResizeLogger = {
    info() {},
    warn() {},
    error(...args: unknown[]) {
      errors.push(args);
    },
  };
  return { errors, logger };
}

describe('taps', () => {
  test('taps seeded as a function or an array run in order, and add() appends', async () => {
    const { logger } = recorder();
    const calls: string[] = [];
    const tap =
      (label: string) =>
      <T>(value: T): T => {
        calls.push(label);
        return value;
      };
    const seeded = [tap('a'), tap('b')];
    const bus = new HookBus({
      logger,
      taps: { onPreviewGenerated: seeded, onPreviewReplaced: tap('single') },
    });
    // The seeded array is copied: changing it later does not add a tap.
    seeded.push(tap('late'));
    bus.add('onPreviewGenerated', tap('c'));
    await bus.runObservers('onPreviewGenerated', preview, { mediaId: 'm' });
    assert.deepEqual(calls, ['a', 'b', 'c']);
    await bus.runObservers('onPreviewReplaced', preview, { mediaId: 'm' });
    assert.deepEqual(calls, ['a', 'b', 'c', 'single']);
  });
});

test('a hook left undefined is no tap', async () => {
  const { errors, logger } = recorder();
  const bus = new HookBus({
    logger,
    taps: { onPreviewGenerated: undefined, onPreviewReplaced: [] },
  });
  await bus.runObservers('onPreviewGenerated', preview, { mediaId: 'm' });
  await bus.runObservers('onPreviewReplaced', preview, { mediaId: 'm' });
  assert.deepEqual(errors, []);
  let calls = 0;
  bus.add('onPreviewGenerated', () => {
    calls++;
  });
  await bus.runObservers('onPreviewGenerated', preview, { mediaId: 'm' });
  assert.equal(calls, 1);
});

describe('runObservers', () => {
  test('awaits every tap in registration order', async () => {
    const { logger } = recorder();
    const bus = new HookBus({ logger });
    const order: number[] = [];
    bus.add('afterTaskComplete', async () => {
      await Promise.resolve();
      order.push(1);
    });
    bus.add('afterTaskComplete', () => {
      order.push(2);
    });
    await bus.runObservers('afterTaskComplete', task);
    assert.deepEqual(order, [1, 2]);
  });

  test('a throwing tap is logged and does not stop later taps', async () => {
    const { errors, logger } = recorder();
    const bus = new HookBus({ logger });
    const seen: string[] = [];
    bus.add('onTaskFailed', () => {
      throw new Error('boom');
    });
    bus.add('onTaskFailed', () => {
      seen.push('second');
    });
    await bus.runObservers('onTaskFailed', task, new Error('x'));
    assert.deepEqual(seen, ['second']);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /onTaskFailed/);
  });
});
