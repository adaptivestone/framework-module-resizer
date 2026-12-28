import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import { resetResizerForTests } from '../resizer.ts';
import {
  fakeMedia,
  memoryLocks,
  observedQueue,
  sigtermOnceClaimed,
} from '../testHelpers/fakes.ts';
import { makeResizeConfig } from '../testHelpers/resizeConfig.ts';
import ResizeWorker from './ResizeWorkerCommand.ts';
import { FrameworkResizer } from './resizer.ts';

afterEach(() => {
  resetAppInstance();
  resetResizerForTests();
});

// A fake app recording which config files the command reads.
function installApp(): string[] {
  const asked: string[] = [];
  setAppInstance({
    getConfig(name: string) {
      asked.push(name);
      return name === 'resize' ? makeResizeConfig() : {};
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  return asked;
}

describe('ResizeWorker CLI contract', () => {
  for (const args of [undefined, {}, { queue: 'bulk' }]) {
    test(`reads worker settings from src/config/resize.ts (args ${JSON.stringify(args)})`, async () => {
      const asked = installApp();
      const command = new ResizeWorker(undefined, undefined, args);
      // worker.enabled is false in these settings: this process consumes nothing.
      assert.equal(await command.run(), false);
      assert.deepEqual(asked, ['resize']);
    });
  }

  test('run() resolves false for inline-only wiring', async () => {
    setAppInstance({
      getConfig: () => makeResizeConfig({ worker: { enabled: true } }),
      getModel: () => ({}),
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    new FrameworkResizer({
      storage: {
        download: async () => Buffer.alloc(0),
        upload: async () => ({ key: 'k' }),
        publicUrl: () => '',
      },
      media: fakeMedia(),
    });
    assert.equal(await new ResizeWorker(undefined, undefined, {}).run(), false);
  });

  test('--queue may be repeated; one --queue passes a single name', {
    timeout: 10_000,
  }, async () => {
    assert.equal(ResizeWorker.commandArguments.queue.type, 'string');
    assert.equal(ResizeWorker.commandArguments.queue.multiple, true);
    for (const queue of [['default', 'bulk'], ['bulk']]) {
      resetResizerForTests();
      resetAppInstance();
      setAppInstance({
        getConfig: () => makeResizeConfig({ worker: { enabled: true } }),
        getModel: () => ({}),
        logger: { info() {}, warn() {}, error() {} },
      } as never);
      const { tasks, claimedQueues } = observedQueue(sigtermOnceClaimed(queue));
      new FrameworkResizer({
        storage: {
          download: async () => Buffer.alloc(0),
          upload: async () => ({ key: 'k' }),
          publicUrl: () => '',
        },
        media: fakeMedia(),
        locks: memoryLocks(),
        tasks,
      });
      const command = new ResizeWorker(undefined, undefined, { queue });
      assert.equal(await command.run(), true);
      assert.deepEqual([...new Set(claimedQueues)].sort(), [...queue].sort());
    }
  });

  test('provides the Mongo connection name expected by BaseCli', () => {
    // BaseCli lowercases the command name and passes parsedArgs.values as the second argument.
    const connectionName = ResizeWorker.getMongoConnectionName('resizeworker', {
      help: false,
    });

    assert.equal(connectionName, 'CLI: ResizeWorker');
  });

  test('keeps the connection name stable when CLI arguments change', () => {
    assert.equal(
      ResizeWorker.getMongoConnectionName('resizeworker', { help: false }),
      ResizeWorker.getMongoConnectionName('resizeworker', {
        maxWaitMin: 5,
        verbose: true,
      }),
    );
  });
});
