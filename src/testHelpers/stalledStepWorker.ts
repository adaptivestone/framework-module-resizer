// Test-only: a real worker process whose variantStep stalls for 20 s, stopped the way a deploy stops
// one, with SIGTERM, under stopGraceMs 2000. worker.test.ts spawns it and watches runWorker()
// return by the stop deadline while the step still runs.
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { Resizer } from '../resizer.ts';
import { runWorker } from '../worker.ts';
import { fakeMedia, MemoryTaskQueue, memoryStorage } from './fakes.ts';
import { makeImageConfig } from './resizeConfig.ts';

const print = (line: unknown) => {
  process.stdout.write(`${String(line)}\n`);
};
const logger = { info: print, warn: print, error: print };
const tasks = new MemoryTaskQueue({
  timing: { idlePollMs: 5, taskTimeoutMs: 60_000 },
});
const { storage, files } = memoryStorage();
files.set(
  'm1',
  await sharp({
    create: {
      width: 40,
      height: 20,
      channels: 3,
      background: { r: 255, g: 0, b: 0 },
    },
  })
    .png()
    .toBuffer(),
);
const resizer = new Resizer({
  config: makeImageConfig({ formats: ['webp'] }),
  logger,
  storage,
  media: fakeMedia({
    load: async (id) => ({
      id,
      original: { storageRef: { key: id }, width: 40, height: 20 },
      previews: [],
    }),
  }),
  tasks,
  pipelines: {
    default: {
      variantSteps: [
        async (r) => {
          print('the step is stalled');
          await delay(20_000);
          return r;
        },
      ],
    },
  },
});
await tasks.add({
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'default',
  previews: [
    {
      sizeKey: '20x10',
      format: 'webp',
      requestedWidth: 20,
      requestedHeight: 10,
    },
  ],
});

const stop = new AbortController();
process.once('SIGTERM', () => {
  stop.abort();
});
await runWorker({
  logger,
  resizers: [resizer],
  signal: stop.signal,
  stopGraceMs: 2000,
});
print('runWorker returned');
