// A real profile worker whose completion observer never settles; the parent sends SIGTERM.
import sharp from 'sharp';
import { createResizer } from '../factory/createResizer.ts';
import type { MediaLike } from '../types.d.ts';
import { runWorker } from '../worker.ts';
import { docMedia, MemoryTaskQueue, memoryStorage } from './fakes.ts';

const print = (line: unknown) => {
  process.stdout.write(`${String(line)}\n`);
};
const logger = { info: print, warn: print, error: print };
const tasks = new MemoryTaskQueue({ timing: { idlePollMs: 5 } });
const docs = new Map<string, MediaLike>();
const files = memoryStorage();
const images = await createResizer(
  {},
  {
    profiles: {
      thumb: { geometry: { mode: 'inside', width: 10 }, formats: ['webp'] },
    },
    storage: files.storage,
    media: docMedia(docs),
    tasks,
    logger,
  },
);
const body = await sharp({
  create: { width: 20, height: 20, channels: 3, background: 'red' },
})
  .png()
  .toBuffer();
const original = await images.uploadOriginal({ body, visibility: 'private' });
docs.set('gone', { id: 'gone', original, previews: [] });
await images.ensure('gone', ['thumb'], { mode: 'queue' });
docs.delete('gone');
images.hook('afterTaskComplete', () => {
  print('the tap is hanging');
  return new Promise<void>(() => {});
});
const stop = new AbortController();
process.once('SIGTERM', () => {
  stop.abort();
});
await runWorker({ logger, resizers: [images], signal: stop.signal });
print('runWorker returned');
