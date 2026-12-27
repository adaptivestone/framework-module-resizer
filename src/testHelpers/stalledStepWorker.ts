// A real profile step ignores shutdown; only the worker deadline ends the wait for it.
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { createResizer } from '../factory/createResizer.ts';
import type { MediaLike } from '../types.d.ts';
import { runWorker } from '../worker.ts';
import { docMedia, MemoryTaskQueue, memoryStorage } from './fakes.ts';

const print = (line: unknown) => {
  process.stdout.write(`${String(line)}\n`);
};
const logger = { info: print, warn: print, error: print };
const tasks = new MemoryTaskQueue({
  timing: { idlePollMs: 5, taskTimeoutMs: 60_000 },
});
const docs = new Map<string, MediaLike>();
const { storage } = memoryStorage();
let uploads = 0;
const upload = storage.upload.bind(storage);
storage.upload = async (args) => {
  uploads++;
  return upload(args);
};
const media = docMedia(docs);
const images = await createResizer(
  {},
  {
    profiles: {
      thumb: { geometry: { mode: 'inside', width: 20 }, formats: ['webp'] },
    },
    storage,
    media,
    tasks,
    logger,
    pipelines: {
      default: {
        steps: [
          async (raster) => {
            print('the step is stalled');
            // The host's work does not keep Node alive after the worker has flushed and returned.
            await delay(20_000, undefined, { ref: false });
            return raster;
          },
        ],
      },
    },
  },
);
const body = await sharp({
  create: { width: 40, height: 20, channels: 3, background: 'red' },
})
  .png()
  .toBuffer();
const original = await images.uploadOriginal({ body, visibility: 'private' });
docs.set('m1', { id: 'm1', original, previews: [] });
await images.ensure('m1', ['thumb'], { mode: 'queue' });
uploads = 0;
const stop = new AbortController();
process.once('SIGTERM', () => {
  stop.abort();
});
await runWorker({
  logger,
  resizers: [images],
  signal: stop.signal,
  stopGraceMs: 2000,
});
print(
  `runWorker returned; preview uploads ${uploads}; commits ${media.commitCalls.length}`,
);
