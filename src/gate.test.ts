import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import sharp from 'sharp';
import type { TaskQueue } from './contracts/taskQueue.ts';
import { ResizeStorageError } from './errors.ts';
import { Resizer, resetResizerForTests } from './resizer.ts';
import {
  clockLocks,
  docMedia,
  MemoryTaskQueue,
  PlainTaskQueue,
} from './testHelpers/fakes.ts';
import { workUntil } from './testHelpers/work.ts';
import type { MediaLike, ProfileCatalog } from './types.d.ts';

const logger = { info() {}, warn() {}, error() {} };
const bytes = await sharp({
  create: { width: 32, height: 24, channels: 3, background: '#08f' },
})
  .png()
  .toBuffer();
const profiles = {
  small: { mode: 'inside', width: 8, formats: ['webp'] },
  large: { mode: 'inside', width: 16, formats: ['webp'] },
} as const satisfies ProfileCatalog;
afterEach(resetResizerForTests);
async function world(
  tasks: TaskQueue,
  download: () => Promise<Buffer> = async () => bytes,
) {
  const file: MediaLike = {
    id: 'm1',
    original: {
      storageRef: { key: 'original' },
      sourceRevision: 'source-1',
      format: 'png',
      width: 32,
      height: 24,
    },
    previews: [],
  };
  const locks = clockLocks();
  const media = docMedia(new Map([['m1', file]]));
  let uploads = 0;
  const resizer = new Resizer({
    profiles,
    tasks,
    locks,
    media,
    logger,
    storage: {
      download,
      upload: async ({ key }) => {
        uploads++;
        return { key };
      },
      publicUrl: () => '/preview',
    },
  });
  await resizer.ready();
  return { resizer, file, locks, media, uploads: () => uploads };
}

for (const Queue of [MemoryTaskQueue, PlainTaskQueue]) {
  test(`1000 lazy reads share one confirmed task on ${Queue.name}`, async () => {
    const tasks = new Queue();
    const s = await world(tasks);
    const reads = await Promise.all(
      Array.from({ length: 1000 }, () =>
        s.resizer.readAndQueue(s.file, ['small']),
      ),
    );
    assert.ok(
      reads.every(
        (read) =>
          read.view[0].status === 'missing' &&
          read.results[0].status === 'accepted',
      ),
    );
    assert.equal(tasks.rows.length, 1);
    assert.equal(tasks.added.length, 1);
    assert.equal(s.uploads(), 0);
  });
}

test('pure reads do no media, queue, lock or rendering work', async () => {
  const tasks = new MemoryTaskQueue();
  const s = await world(tasks);
  s.media.loadMedia = () => assert.fail('read must use the supplied document');
  tasks.add = () => assert.fail('read must not enqueue');
  s.locks.acquire = () => assert.fail('read must not lock');
  assert.deepEqual(
    s.resizer.read(s.file, ['small', 'large']).map((row) => row.status),
    ['missing', 'missing'],
  );
  assert.equal(s.uploads(), 0);
});

test('a pending database task retains new profiles and the worker drains their union', async () => {
  const tasks = new MemoryTaskQueue({ timing: { idlePollMs: 2 } });
  const s = await world(tasks);
  await s.resizer.readAndQueue(s.file, ['small']);
  const second = await s.resizer.readAndQueue(s.file, ['large']);
  assert.equal(second.results[0].status, 'accepted');
  assert.equal(tasks.rows.length, 1);
  assert.equal(tasks.rows[0].task.previews.length, 2);
  await workUntil(
    { logger, resizers: [s.resizer] },
    () => tasks.rows[0].status === 'completed',
  );
  assert.deepEqual(
    s.resizer.read(s.file, ['small', 'large']).map((row) => row.status),
    ['ready', 'ready'],
  );
  assert.equal(s.uploads(), 2);
});

test('broker gates cover identical payloads and release after the task completes', async () => {
  const tasks = new PlainTaskQueue({ timing: { idlePollMs: 2 } });
  const s = await world(tasks);
  await s.resizer.ensure('m1', ['small'], { mode: 'queue' });
  const key = tasks.rows[0].task.gateKey;
  assert.ok(key);
  assert.ok(s.locks.entry(key));
  const repeated = (await s.resizer.ensure('m1', ['small'], { mode: 'queue' }))
    .results;
  assert.equal(repeated[0].status, 'unconfirmed');
  const distinct = (await s.resizer.ensure('m1', ['large'], { mode: 'queue' }))
    .results;
  assert.equal(distinct[0].status, 'accepted');
  assert.equal(tasks.rows.length, 2);
  await workUntil({ logger, resizers: [s.resizer] }, () =>
    tasks.rows.every((row) => row.status === 'completed'),
  );
  assert.equal(s.locks.entry(key), undefined);
  assert.equal(s.uploads(), 2);
});

test('broker retry backoff retains the identical-payload gate without discarding other profiles', async () => {
  const tasks = new PlainTaskQueue({
    timing: { idlePollMs: 2, retryBackoffMs: { base: 60_000, max: 60_000 } },
  });
  const s = await world(tasks, async () => {
    throw new ResizeStorageError('offline');
  });
  await s.resizer.ensure('m1', ['small'], { mode: 'queue' });
  await workUntil(
    { logger, resizers: [s.resizer] },
    () => tasks.rows[0].status === 'pending' && tasks.rows[0].attempts === 1,
  );
  const key = tasks.rows[0].task.gateKey;
  assert.ok(key);
  assert.ok((s.locks.entry(key)?.expiresAt ?? 0) > Date.now() + 50_000);
  assert.equal(
    (await s.resizer.ensure('m1', ['small'], { mode: 'queue' })).results[0]
      .status,
    'unconfirmed',
  );
  assert.equal(
    (await s.resizer.ensure('m1', ['large'], { mode: 'queue' })).results[0]
      .status,
    'accepted',
  );
  assert.equal(tasks.rows.length, 2);
});

test('a bulk request does not block default-queue lazy demand', async () => {
  const tasks = new MemoryTaskQueue({ timing: { idlePollMs: 2 } });
  const s = await world(tasks);
  await s.resizer.ensure('m1', ['large'], { mode: 'queue', queue: 'bulk' });
  await s.resizer.readAndQueue(s.file, ['small']);
  assert.deepEqual(
    tasks.rows.map((row) => row.task.queue),
    ['bulk', 'default'],
  );
  await workUntil(
    { logger, resizers: [s.resizer] },
    () => tasks.rows[1].status === 'completed',
  );
  assert.equal(tasks.rows[0].status, 'pending');
  assert.equal(tasks.rows[0].attempts, 0);
  assert.deepEqual(
    s.resizer.read(s.file, ['small', 'large']).map((row) => row.status),
    ['ready', 'missing'],
  );
});

test('a broker source revision change has its own payload gate', async () => {
  const tasks = new PlainTaskQueue();
  const s = await world(tasks);
  await s.resizer.ensure('m1', ['small'], { mode: 'queue' });
  assert.ok(s.file.original);
  s.file.original = { ...s.file.original, sourceRevision: 'source-2' };
  assert.equal(
    (await s.resizer.ensure('m1', ['small'], { mode: 'queue' })).results[0]
      .status,
    'accepted',
  );
  assert.notEqual(tasks.rows[0].task.gateKey, tasks.rows[1].task.gateKey);
});
