import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import defaultResizeConfig from '../config/resize.ts';
import { resetResizerForTests } from '../resizer.ts';
import {
  fakeMedia,
  MemoryTaskQueue,
  memoryLocks,
  observedQueue,
  sigtermOnceClaimed,
} from '../testHelpers/fakes.ts';
import { makeResizeConfig } from '../testHelpers/resizeConfig.ts';
import type { FrameworkWorkerConfig } from '../types.d.ts';
import { FrameworkResizer } from './resizer.ts';
import { runResizeWorker } from './worker.ts';

const profiles = {
  thumb: { mode: 'inside' as const, width: 8, formats: ['webp'] },
};

const installApp = (worker?: Partial<FrameworkWorkerConfig>) => {
  const errors: string[] = [];
  setAppInstance({
    getConfig: () => ({
      ...defaultResizeConfig,
      mediaModelName: 'File',
      ...(worker ? { worker } : {}),
    }),
    getModel: () => undefined,
    logger: {
      info() {},
      warn() {},
      error: (m: string) => errors.push(m),
    },
  } as never);
  return { errors };
};

const stubStorage = {
  download: async () => Buffer.alloc(0),
  upload: async () => ({ key: 'k' }),
  publicUrl: () => '',
};

describe('runResizeWorker', () => {
  beforeEach(() => {
    resetResizerForTests();
  });
  afterEach(() => {
    resetAppInstance();
  });

  test('runResizeWorker resolves true after a run', {
    timeout: 10_000,
  }, async () => {
    installApp();
    const { tasks } = observedQueue(sigtermOnceClaimed(['default']));
    new FrameworkResizer({
      profiles,
      storage: stubStorage,
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
    });
    assert.equal(await runResizeWorker(), true);
  });

  test('runResizeWorker resolves false for inline-only wiring', async () => {
    const { errors } = installApp();
    new FrameworkResizer({
      profiles,
      storage: stubStorage,
      media: fakeMedia(),
    });
    assert.equal(await runResizeWorker(), false);
    assert.deepEqual(errors, [
      'resize worker: no Resizer has a task queue (inline-only wiring)',
    ]);
  });

  test('the worker reads worker from resize.ts, whatever file its Resizers read', async () => {
    const asked: string[] = [];
    setAppInstance({
      getConfig: (name: string) => {
        asked.push(name);
        return name === 'resize'
          ? { worker: { sharpConcurrency: 0 } }
          : makeResizeConfig();
      },
      getModel: () => undefined,
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    new FrameworkResizer({
      profiles,
      name: 'listings',
      configName: 'resizeListings',
    });
    await assert.rejects(runResizeWorker(), {
      code: 'RESIZE_CONFIG_INVALID',
      message: /`worker\.sharpConcurrency` in src\/config\/resize\.ts/,
    });
    assert.deepEqual(asked, ['resize']);
  });

  test('runResizeWorker passes a queue list to runWorker', {
    timeout: 10_000,
  }, async () => {
    installApp();
    const queues = ['default', 'bulk'];
    const { tasks, claimedQueues } = observedQueue(sigtermOnceClaimed(queues));
    new FrameworkResizer({
      profiles,
      storage: stubStorage,
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
    });
    await runResizeWorker({ queue: queues });
    assert.deepEqual([...new Set(claimedQueues)].sort(), ['bulk', 'default']);
  });

  test('runResizeWorker passes worker.stopGraceMs: a claim that never answers ends the run at the deadline', {
    timeout: 10_000,
  }, async () => {
    installApp({ stopGraceMs: 100 });
    const tasks = new MemoryTaskQueue({ timing: { idlePollMs: 1 } });
    tasks.claim = () => {
      process.emit('SIGTERM');
      return new Promise<never>(() => {});
    };
    new FrameworkResizer({
      profiles,
      storage: stubStorage,
      media: fakeMedia(),
      locks: memoryLocks(),
      tasks,
    });
    const started = performance.now();
    assert.equal(await runResizeWorker(), true);
    assert.ok(performance.now() - started < 2000);
  });

  test('names the command fix when the worker process built no Resizer', async () => {
    installApp();
    await assert.rejects(
      runResizeWorker(),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, 'RESIZE_NO_RESIZER');
        assert.match(
          err.message,
          /src\/commands\/ResizeWorker\.ts must import src\/resizer\.ts/,
        );
        return true;
      },
    );
  });
});
