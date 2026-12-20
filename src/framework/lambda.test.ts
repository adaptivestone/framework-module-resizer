import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import sharp from 'sharp';
import defaultResizeConfig from '../config/resize.ts';
import { SqsTaskQueue } from '../drivers/sqs.ts';
import { createSqsHandler } from '../lambda.ts';
import { resetResizerForTests } from '../resizer.ts';
import { clockLocks, docMedia, silentLogger } from '../testHelpers/fakes.ts';
import {
  contextOf,
  fakeSqs,
  QUEUE_URL,
  recordOf,
} from '../testHelpers/pushHarness.ts';
import type { MediaLike } from '../types.d.ts';
import { FrameworkResizer } from './resizer.ts';

const jpeg = await sharp({
  create: { width: 64, height: 48, channels: 3, background: '#c22' },
})
  .jpeg()
  .toBuffer();
afterEach(() => {
  resetResizerForTests();
  resetAppInstance();
});

test('Framework profile demand is delivered unchanged through the public SQS handler', async () => {
  setAppInstance({
    getConfig: () => ({
      ...defaultResizeConfig,
      concurrency: 1,
      formats: ['jpeg'],
      mediaModelName: 'File',
    }),
    getModel: () => undefined,
    logger: silentLogger,
  } as never);
  const sqs = fakeSqs();
  const file: MediaLike = {
    id: 'm1',
    original: {
      storageRef: { key: 'original' },
      sourceRevision: 'framework-source',
      format: 'jpeg',
      width: 64,
      height: 48,
    },
    previews: [],
  };
  const images = new FrameworkResizer({
    profiles: {
      small: { geometry: { mode: 'width', width: 16 }, formats: ['jpeg'] },
      large: { geometry: { mode: 'width', width: 24 }, formats: ['jpeg'] },
    },
    storage: {
      download: async () => jpeg,
      upload: async ({ key }) => ({ key }),
      publicUrl: () => '/preview',
    },
    media: docMedia(new Map([['m1', file]])),
    locks: clockLocks(),
    tasks: new SqsTaskQueue({
      queueUrl: QUEUE_URL,
      client: sqs.client as never,
      logger: silentLogger,
    }),
  });
  const demand = await images.ensure('m1', ['small', 'large'], {
    mode: 'queue',
  });
  assert.ok(demand.every((row) => row.status === 'accepted'));
  const body = String(sqs.sends()[0].MessageBody);
  const handler = createSqsHandler({
    resizers: [images],
    logger: silentLogger,
  });
  const out = await handler(
    { Records: [recordOf('a', { body })] },
    contextOf(60_000),
  );
  assert.deepEqual(out.batchItemFailures, []);
  assert.equal(file.previews?.length, 2);
  assert.equal(sqs.deletes(), 1);
  assert.deepEqual(
    images.read(file, ['small', 'large']).map((row) => row.status),
    ['ready', 'ready'],
  );
  assert.deepEqual(
    (await images.ensure('m1', ['small', 'large'], { mode: 'queue' })).map(
      (row) => row.status,
    ),
    ['alreadyReady', 'alreadyReady'],
  );
});
