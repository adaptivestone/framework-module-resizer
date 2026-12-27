import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { LeasedTask } from './drivers.ts';
import { HookBus } from './hooks.ts';
import type { Preview } from './index.ts';
import type { ResizeEventBus, ResizeLogger } from './types.d.ts';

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

// A recording logger (logger.error pushes to `errors`) and event bus (emit pushes to `emitted`,
// or throws when emitThrows).
function recorder(opts: { emitThrows?: boolean } = {}): {
  errors: unknown[][];
  emitted: unknown[][];
  logger: ResizeLogger;
  events: ResizeEventBus;
} {
  const errors: unknown[][] = [];
  const emitted: unknown[][] = [];
  const logger: ResizeLogger = {
    info() {},
    warn() {},
    error(...args: unknown[]) {
      errors.push(args);
    },
  };
  const events: ResizeEventBus = {
    emit(name: string, ...args: unknown[]) {
      if (opts.emitThrows) {
        throw new Error('emit boom');
      }
      emitted.push([name, ...args]);
    },
  };
  return { errors, emitted, logger, events };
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
    await bus.runObservers('onPreviewGenerated', preview);
    assert.deepEqual(calls, ['a', 'b', 'c']);
    await bus.runObservers('onPreviewReplaced', preview);
    assert.deepEqual(calls, ['a', 'b', 'c', 'single']);
  });
});

describe('runObservers', () => {
  test('awaits every tap in registration order', async () => {
    const { logger, events } = recorder();
    const bus = new HookBus({ logger, events });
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
    const { errors, logger, events } = recorder();
    const bus = new HookBus({ logger, events });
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

  test('mirrors onto the event bus as resize:<name> BEFORE the taps run', async () => {
    const { emitted, logger, events } = recorder();
    const bus = new HookBus({ logger, events });
    let emittedLenWhenTapRan = -1;
    bus.add('onPreviewGenerated', () => {
      emittedLenWhenTapRan = emitted.length;
    });
    await bus.runObservers('onPreviewGenerated', preview);
    assert.equal(emittedLenWhenTapRan, 1); // the emit already happened before the tap
    assert.deepEqual(emitted[0], ['resize:onPreviewGenerated', preview]);
  });

  test('a missing event bus is fine — taps still run', async () => {
    const { logger } = recorder();
    const bus = new HookBus({ logger }); // no events
    const seen: string[] = [];
    bus.add('afterTaskComplete', () => {
      seen.push('ran');
    });
    await bus.runObservers('afterTaskComplete', task);
    assert.deepEqual(seen, ['ran']);
  });

  test('a THROWING events.emit is caught (logged) and taps still run', async () => {
    const { errors, logger, events } = recorder({ emitThrows: true });
    const bus = new HookBus({ logger, events });
    const seen: string[] = [];
    bus.add('onTaskDeadLettered', () => {
      seen.push('ran');
    });
    await bus.runObservers('onTaskDeadLettered', task, new Error('x'));
    assert.deepEqual(seen, ['ran']);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /onTaskDeadLettered/);
  });
});
