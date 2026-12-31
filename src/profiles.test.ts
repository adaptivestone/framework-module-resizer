import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { MediaLike, MediaStore } from './drivers.ts';
import { ResizeSetupError } from './errors.ts';
import { createResizer, type ProfileCatalog } from './index.ts';
import { metricsOf, processorOf } from './resizer.ts';
import {
  docMedia,
  MemoryTaskQueue,
  memoryStorage,
} from './testHelpers/fakes.ts';

const logger = { info() {}, warn() {}, error() {} };
const body = await sharp({
  create: { width: 100, height: 80, channels: 3, background: 'red' },
})
  .png()
  .toBuffer();
const profiles = {
  avatar: {
    mode: 'cover',
    width: 300,
    height: 300,
    formats: ['webp', 'jpeg'],
    pipeline: 'avatar',
  },
  article: {
    mode: 'inside',
    width: 50,
    height: 50,
    formats: ['webp'],
  },
} as const satisfies ProfileCatalog;

async function world(queue?: MemoryTaskQueue, log = logger) {
  const docs = new Map<string, MediaLike>();
  const files = memoryStorage({ withDelete: true });
  const media = docMedia(docs);
  const build = (quality = 80, version = '1') =>
    createResizer(
      { encode: { formats: { webp: { quality }, jpeg: { quality } } } },
      {
        profiles,
        logger: log,
        storage: files.storage,
        media,
        tasks: queue,
        pipelines: {
          default: { version },
          avatar: { version, steps: [(r) => r] },
        },
      },
    );
  const images = await build();
  const original = await images.uploadOriginal({ body, visibility: 'private' });
  const file: MediaLike = { id: 'a', original, previews: [] };
  docs.set('a', file);
  return { images, file, media, build, ...files };
}

test('the minimal card flow keeps originals private and only serves stored previews', async () => {
  const records = new Map<string, MediaLike>();
  const { storage } = memoryStorage();
  const visibility: string[] = [];
  const upload = storage.upload;
  storage.upload = (input) => {
    visibility.push(input.visibility);
    return upload(input);
  };
  const images = await createResizer(
    {},
    {
      logger,
      storage,
      media: docMedia(records),
      profiles: { card: { mode: 'cover', width: 40, height: 30 } },
    },
  );
  const file: MediaLike = {
    id: '1',
    original: await images.uploadOriginal({ body }),
    previews: [],
  };
  records.set('1', file);
  assert.equal(images.url(file, 'card'), undefined);
  const report = await images.ensure('1', 'card');
  assert.equal(report.ok, true);
  assert.equal(report.ready, true);
  assert.deepEqual(report.issues, []);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].format, 'webp');
  assert.equal(report.results[0].status, 'created');
  assert.deepEqual(visibility, ['private', 'public']);
  assert.match(images.url(file, 'card') ?? '', /\.webp$/);
  const repeated = await images.ensure('1', ['card', 'card']);
  assert.deepEqual(
    repeated.results.map((row) => row.status),
    ['alreadyReady'],
  );
  assert.equal(repeated.ready, true);
  assert.equal(visibility.length, 2);
});

test('default queue submission is distinct from readiness and a URL lookup never queues', async () => {
  const queue = new MemoryTaskQueue();
  const { images, file } = await world(queue);
  assert.equal(images.url(file, 'avatar'), undefined);
  assert.equal(await queue.claim('default', 60_000), null);
  const queued = await images.ensure('a', 'avatar');
  assert.equal(queued.ok, true);
  assert.equal(queued.ready, false);
  assert.deepEqual(queued.issues, []);
  assert.deepEqual(
    queued.results.map((row) => row.status),
    ['accepted', 'accepted'],
  );
  assert.equal(images.url(file, 'avatar'), undefined);
  const task = await queue.claim('default', 60_000);
  assert.ok(task);
  await processorOf(images).processTask(task);
  const { view, ok, ready } = await images.readAndQueue(file, 'avatar');
  assert.equal(ok && ready, true);
  assert.equal(view[0].status, 'ready');
  assert.equal(images.url(file, 'avatar'), view[0].url);
  assert.equal(view[0].format, 'webp');
});

test('an unconfirmed queue never silently falls back to inline processing', async () => {
  const queue = new MemoryTaskQueue();
  queue.add = async () => ({ status: 'unconfirmed' });
  const { images, file } = await world(queue);
  const { ok, ready, issues } = await images.ensure('a', 'article');
  assert.equal(ok, false);
  assert.equal(ready, false);
  assert.equal(issues[0].status, 'unconfirmed');
  assert.equal(images.url(file, 'article'), undefined);
  assert.deepEqual(file.previews, []);
});

test('a failed queue request names the code of the queue as its reason, else a general one', async () => {
  const queue = new MemoryTaskQueue({ timing: { enqueueTimeoutMs: 20 } });
  const { images } = await world(queue);
  const add = queue.add;
  for (const [behaviour, reason, retryable] of [
    [
      async () => ({ status: 'unconfirmed' }),
      'RESIZE_ENQUEUE_UNCONFIRMED',
      true,
    ],
    [
      async () => ({ status: 'unconfirmed', causeCode: '' }),
      'RESIZE_ENQUEUE_UNCONFIRMED',
      true,
    ],
    [
      async () => ({
        status: 'unconfirmed',
        retryable: false,
        causeCode: 'RESIZE_MONGO_MODEL_MISSING',
      }),
      'RESIZE_MONGO_MODEL_MISSING',
      false,
    ],
    [
      async () => {
        throw new Error('socket hang up');
      },
      'RESIZE_ENQUEUE_QUEUE_FAILED',
      true,
    ],
    [
      async () => {
        throw new ResizeSetupError('no package', {
          code: 'RESIZE_PEER_MISSING',
        });
      },
      'RESIZE_PEER_MISSING',
      true,
    ],
    [() => new Promise(() => {}), 'RESIZE_QUEUE_TIMEOUT', true],
  ] as const) {
    queue.add = behaviour as typeof add;
    const { issues } = await images.ensure('a', 'article');
    assert.deepEqual(issues, [
      {
        profile: 'article',
        format: 'webp',
        status: 'unconfirmed',
        reason,
        retryable,
      },
    ]);
  }
});

test('url returns the first ready format, never one of other settings or of an old source', async () => {
  const { media, storage, file } = await world();
  const build = (quality: number) =>
    createResizer(
      { encode: { formats: { webp: { quality }, jpeg: { quality: 80 } } } },
      {
        logger,
        media,
        storage,
        profiles: {
          card: {
            mode: 'inside',
            width: 40,
            formats: ['webp', 'jpeg'],
          },
        },
      },
    );
  const initial = await build(80);
  await initial.ensure('a', 'card');
  const current = await build(70);
  const [webp, jpeg] = current.read(file, 'card');
  assert.equal(webp.status, 'missing');
  assert.ok(jpeg.status === 'ready');
  assert.equal(current.url(file, 'card'), jpeg.url);
  const webpOnly = {
    ...file,
    previews: file.previews?.filter((row) => row.format === 'webp'),
  };
  assert.equal(current.url(webpOnly, 'card'), undefined);
  assert.ok(file.original);
  file.original.sourceRevision = 'replaced';
  assert.equal(current.url(file, 'card'), undefined);
});

test('typed read needs no store, queue or renderer and reports every requested format', async () => {
  const { images, file, media, storage } = await world();
  const names = ['avatar', 'article', 'avatar'] as const;
  const snapshot = Object.freeze({ ...file, previews: Object.freeze([]) });
  const statuses = (rows: readonly { status: string }[]) =>
    rows.map((row) => row.status);
  assert.deepEqual(statuses(images.read(snapshot, names)), [
    'missing',
    'missing',
    'missing',
  ]);
  assert.deepEqual(
    statuses((await images.ensure('a', names, { mode: 'inline' })).results),
    ['created', 'created', 'created'],
  );
  assert.deepEqual(
    statuses((await images.ensure('a', names, { mode: 'queue' })).results),
    ['alreadyReady', 'alreadyReady', 'alreadyReady'],
  );
  assert.equal(snapshot.previews.length, 0);
  media.loadMedia = () => {
    throw Error('unexpected store read');
  };
  const view = images.read(file, names);
  assert.deepEqual(statuses(view), ['ready', 'ready', 'ready']);
  assert.deepEqual(
    view.map((entry) =>
      entry.status === 'ready'
        ? [entry.profile, entry.format, entry.width, entry.height]
        : entry,
    ),
    [
      ['avatar', 'webp', 80, 80],
      ['avatar', 'jpeg', 80, 80],
      ['article', 'webp', 50, 40],
    ],
  );
  storage.publicUrl = () => {
    throw Error('broken URL configuration');
  };
  assert.deepEqual(images.read(file, ['article']), [
    {
      profile: 'article',
      format: 'webp',
      status: 'unavailable',
      reason: 'url',
    },
  ]);
  assert.equal(
    images.read({ ...file, previews: undefined }, ['article'])[0].status,
    'unavailable',
  );
  assert.equal(images.read({ id: 'a' }, ['article'])[0].status, 'unavailable');
  assert.throws(() => images.read(file, ['unknown' as 'avatar']), {
    code: 'RESIZE_SIZE_INVALID',
  });
});

test('read returns plain numbers for dimensions a hydrated document holds as Double', async () => {
  const { images, file } = await world();
  assert.ok((await images.ensure('a', 'article', { mode: 'inline' })).ready);
  const double = (value?: number) =>
    ({ valueOf: () => value }) as unknown as number;
  const previews = file.previews?.map((row) => ({
    ...row,
    actualWidth: double(row.actualWidth),
    actualHeight: double(row.actualHeight),
  }));
  const [entry] = images.read({ ...file, previews }, ['article']);
  assert.equal(entry?.status, 'ready');
  assert.deepEqual(
    entry.status === 'ready' && [entry.width, entry.height],
    [50, 40],
  );
});

test('a changed quality, pipeline version or source makes stored previews missing', async () => {
  const { images, file, build } = await world();
  const names = ['avatar', 'article'] as const;
  await images.ensure('a', names, { mode: 'inline' });
  const other = await build(70);
  assert.deepEqual(
    other.read(file, names).map((row) => row.status),
    ['missing', 'missing', 'missing'],
  );
  const changed = await build(70, '2');
  assert.equal(changed.read(file, ['article'])[0].status, 'missing');
  assert.ok(file.original);
  file.original.sourceRevision = 'new-bytes-at-the-same-address';
  assert.equal(other.read(file, ['article'])[0].status, 'missing');
  assert.equal(images.read(file, ['article'])[0].status, 'missing');
});

test('a read counts once, by its worst entry', async () => {
  const lines: string[] = [];
  const log = { ...logger, info: (line?: string) => lines.push(String(line)) };
  const { images, file, build } = await world(undefined, log);
  await images.ensure('a', 'article', { mode: 'inline' });
  metricsOf(images).flush();
  images.read(file, 'article');
  images.read(file, []);
  images.read(file, ['article', 'avatar']); // one is missing
  images.read({ id: 'a' }, 'article'); // unavailable: no original
  metricsOf(images).flush();
  const other = await build(70);
  other.read(file, 'article'); // stale
  metricsOf(other).flush();
  assert.deepEqual(
    lines.slice(1).map((line) => / s: (.*)$/.exec(line)?.[1]),
    ['reads 4 (ready 2, suppressed 1, failed 1)', 'reads 1 (suppressed 1)'],
  );
});

test('a projection missing counters after invalidation queues the live generation once', async () => {
  const queue = new MemoryTaskQueue();
  const { images, file, media } = await world(queue);
  await images.invalidate({ mediaId: 'a' });
  const { resizeGenerations, ...partial } = file;
  assert.ok(resizeGenerations);
  let loads = 0;
  const load = media.loadMedia;
  media.loadMedia = (id) => {
    loads++;
    return load(id);
  };
  assert.equal(images.url(partial, 'article'), undefined);
  assert.equal(loads, 0);
  const pending = await images.readAndQueue(partial, 'article');
  assert.equal(pending.view[0].status, 'missing');
  assert.equal(pending.results[0].status, 'accepted');
  assert.equal(loads, 1);
  const task = await queue.claim('default', 60_000);
  assert.ok(task);
  assert.equal(task.previews[0].generation, '1:0');
  assert.equal((await processorOf(images).processTask(task)).rendered, 1);
  await queue.complete(task);
  const after = await images.readAndQueue(partial, 'article');
  assert.equal(after.results[0].status, 'alreadyReady');
  assert.equal(queue.added.length, 1);
  loads = 0;
  assert.equal(
    (await images.readAndQueue(file, 'article')).view[0].status,
    'ready',
  );
  assert.equal(
    (await images.readAndQueue(file, 'avatar')).results[0].status,
    'accepted',
  );
  assert.equal(loads, 0);
});

test('generation recovery never schedules a different original or loses the host view', async () => {
  const queue = new MemoryTaskQueue();
  const { images, file, media } = await world(queue);
  const old = { ...file };
  file.original = await images.uploadOriginal({ body });
  const stale = await images.readAndQueue(old, 'article');
  assert.deepEqual(stale.issues, [
    {
      profile: 'article',
      format: 'webp',
      status: 'superseded',
      reason: 'superseded',
      retryable: false,
    },
  ]);
  media.loadMedia = async () => {
    throw new Error('unavailable');
  };
  const failed = await images.readAndQueue(file, 'article');
  assert.equal(failed.view[0].status, 'missing');
  assert.equal(failed.issues[0].reason, 'driver');
  assert.equal(queue.added.length, 0);
});

test('driver diagnostics keep errors out of reports and limit repeated URL warnings', async () => {
  const errors: unknown[] = [];
  const warnings: unknown[] = [];
  const { images, file, media, storage } = await world(undefined, {
    info() {},
    warn(...args: unknown[]) {
      warnings.push(args[1]);
    },
    error(...args: unknown[]) {
      errors.push(args[1]);
    },
  });
  await images.ensure('a', 'avatar');
  const urlError = new Error('storage detail');
  const loadError = new Error('store detail');
  storage.publicUrl = () => {
    throw urlError;
  };
  media.loadMedia = async () => {
    throw loadError;
  };
  assert.equal(images.url(file, 'avatar'), undefined);
  const report = await images.ensure('a', 'avatar');
  assert.equal(report.issues[0].reason, 'driver');
  assert.ok(!JSON.stringify(report).includes(loadError.message));
  assert.deepEqual(warnings, [urlError]);
  assert.deepEqual(errors, [loadError]);
});

test('an inline request logs the error that its report can only call a driver failure', async () => {
  const lines: unknown[][] = [];
  const { images, storage } = await world(undefined, {
    ...logger,
    error: (...args: unknown[]) => lines.push(args),
  });
  const denied = new Error('not authorized to perform: s3:GetObject');
  storage.download = async () => {
    throw denied;
  };

  const { issues } = await images.ensure('a', 'article', { mode: 'inline' });

  assert.deepEqual(issues, [
    {
      profile: 'article',
      format: 'webp',
      status: 'failed',
      reason: 'driver',
      retryable: true,
    },
  ]);
  assert.deepEqual(lines, [
    ['resize ensure: the inline request for media a failed', denied],
  ]);
});

test('lazy demand is canonical on the worker and superseded requests cannot render', async () => {
  const queue = new MemoryTaskQueue();
  const { images, file, build } = await world(queue);
  const { view, results: demand } = await images.readAndQueue(file, [
    'article',
  ]);
  assert.equal(view[0].status, 'missing');
  assert.equal(demand[0].status, 'accepted');
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  const worker = processorOf(images);
  const upgraded = await build(60);
  await assert.rejects(processorOf(upgraded).processTask(task), {
    code: 'RESIZE_SIZE_INVALID',
  });
  assert.deepEqual(Object.keys(task.previews[0]).sort(), [
    'format',
    'generation',
    'profile',
    'recipe',
    'sizeKey',
    'sourceRevision',
  ]);
  Object.assign(task.previews[0], {
    requestedWidth: 2,
    geometry: { mode: 'inside', width: 2 },
  });
  await worker.processTask(task);
  assert.equal(file.previews?.[0].actualWidth, 50);
  assert.equal(images.read(file, ['article'])[0].status, 'ready');
  await images.invalidate({ mediaId: 'a' });
  await worker.processTask(task);
  assert.equal(file.previews?.length, 0);
});

test('missing records and absent queues are explicit outcomes', async () => {
  const { images } = await world();
  assert.equal(
    (await images.ensure('gone', ['article'], { mode: 'inline' })).results[0]
      .status,
    'superseded',
  );
  const [result] = (await images.ensure('a', ['article'], { mode: 'queue' }))
    .results;
  assert.deepEqual(result, {
    profile: 'article',
    format: 'webp',
    status: 'unconfirmed',
    reason: 'RESIZE_ENQUEUE_NO_QUEUE',
    retryable: false,
  });
});

test('profile geometry, pipeline and encoder are validated at construction', async () => {
  const storage = memoryStorage().storage;
  const media = docMedia(new Map());
  for (const spec of [
    { ...profiles.article, width: 0 },
    { ...profiles.article, pipeline: 'unknown' },
    { ...profiles.article, formats: ['unknown'] },
  ]) {
    await assert.rejects(
      createResizer({}, { logger, storage, media, profiles: { test: spec } }),
      {
        code:
          spec.formats[0] === 'unknown'
            ? 'RESIZE_CONFIG_FORMATS_INVALID'
            : 'RESIZE_CONFIG_INVALID',
      },
    );
  }
  await assert.rejects(
    createResizer(
      { encode: { formats: { webp: { quality: 101 } } } },
      {
        logger,
        storage,
        media,
        profiles: { article: profiles.article },
      },
    ),
  );
});

test('a catalog snapshots both geometry and encoder settings', async () => {
  const geometry = { mode: 'inside', width: 15 } as const;
  const spec = { ...geometry, width: 15, formats: ['webp'] };
  const webp = { quality: 70 };
  const file: MediaLike = { id: 'file', previews: [] };
  const media = docMedia(new Map([['file', file]]));
  const { storage } = memoryStorage();
  const images = await createResizer(
    { encode: { formats: { webp } } },
    {
      storage,
      logger,
      profiles: { small: spec },
      media: {
        loadMedia: media.loadMedia,
        commit: media.commit,
        invalidatePreviews: media.invalidatePreviews,
      },
    },
  );
  webp.quality = 1;
  spec.width = 5;
  assert.equal(images.config.encode.formats.webp.quality, 70);
  assert.ok(Object.isFrozen(images.config.encode.formats.webp));
  file.original = await images.uploadOriginal({ body, visibility: 'private' });
  const [result] = (await images.ensure('file', ['small'], { mode: 'inline' }))
    .results;
  assert.equal(result.status, 'created');
  assert.equal(result.preview.actualWidth, 15);
});

test('a timed out queue mutation stays unconfirmed', async () => {
  const queue = new MemoryTaskQueue({ timing: { enqueueTimeoutMs: 20 } });
  let aborted: unknown;
  const { images, file } = await world(queue);
  const { queueIo } = await import('./queueIo.ts');
  queue.add = () => new Promise(() => {});
  const { view, results: demand } = await images.readAndQueue(file, [
    'article',
  ]);
  assert.equal(view[0].status, 'missing');
  assert.equal(demand[0].status, 'unconfirmed');
  assert.equal(demand[0].retryable, true);
  await assert.rejects(
    queueIo(10, (signal) => {
      signal.addEventListener('abort', () => {
        aborted = signal.reason;
      });
      return new Promise(() => {});
    }),
    { code: 'RESIZE_QUEUE_TIMEOUT', retryable: true },
  );
  assert.ok(aborted);
});

test('inline results distinguish a permanent failure from the sibling format that was stored', async () => {
  const { media, storage } = await world();
  const { ResizeSetupError } = await import('./errors.ts');
  const images = await createResizer(
    {},
    {
      logger,
      storage,
      media,
      profiles: { avatar: profiles.avatar },
      pipelines: {
        avatar: {
          version: '2',
          steps: [
            (r, { variant }) => {
              if (variant.format === 'jpeg') {
                throw new ResizeSetupError('unsupported host setting', {
                  retryable: false,
                  code: 'HOST_UNSUPPORTED_SETTING',
                });
              }
              return r;
            },
          ],
        },
      },
    },
  );
  const {
    results: result,
    issues,
    ok,
    ready,
  } = await images.ensure('a', 'avatar');
  assert.equal(ok, false);
  assert.equal(ready, false);
  assert.deepEqual(issues, [result[1]]);
  assert.equal(result[0].status, 'created');
  assert.deepEqual(result[1], {
    profile: 'avatar',
    format: 'jpeg',
    status: 'failed',
    reason: 'HOST_UNSUPPORTED_SETTING',
    retryable: false,
  });
});

test('invalidation by id supersedes an inline render and also retires earlier queued demand', async () => {
  const queue = new MemoryTaskQueue();
  const { images, media, storage, file } = await world(queue);
  const guarded = await createResizer(
    {},
    {
      logger,
      storage,
      media,
      profiles: { avatar: profiles.avatar },
      pipelines: {
        avatar: {
          version: '2',
          beforeSteps: [
            async (r) => {
              await images.invalidate({ mediaId: 'a', pipeline: 'avatar' });
              return r;
            },
          ],
        },
      },
    },
  );
  const request = (await images.ensure('a', ['avatar'], { mode: 'queue' }))
    .results;
  assert.equal(request[0].status, 'accepted');
  const result = (await guarded.ensure('a', ['avatar'], { mode: 'inline' }))
    .results;
  assert.deepEqual(
    result.map((row) => row.status),
    ['superseded', 'superseded'],
  );
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  const outcome = await processorOf(images).processTask(task);
  assert.equal(outcome.rendered, 0);
  assert.deepEqual(file.previews, []);
  await images.ensure('a', ['avatar'], { mode: 'inline' });
  assert.deepEqual(
    images.read(file, ['avatar']).map((row) => row.status),
    ['ready', 'ready'],
  );
});

test('a missing commit protocol is rejected before the first read', async () => {
  const { storage, media } = await world();
  // @ts-expect-error a profile store must implement commit
  const broken: MediaStore = {
    loadMedia: media.loadMedia,
    invalidatePreviews: media.invalidatePreviews,
  };
  await assert.rejects(
    createResizer(
      {},
      {
        logger,
        storage,
        media: broken,
        profiles: { article: profiles.article },
      },
    ),
    { code: 'RESIZE_MEDIA_COMMIT_MISSING', retryable: false },
  );
});

test('portrait and panoramic photos fill a 4:3 listing card, and the gallery retains both outer bands', async () => {
  for (const [width, height] of [
    [480, 900],
    [1200, 420],
  ]) {
    const portrait = height > width;
    const input = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const t = portrait ? y / height : x / width;
        input[(y * width + x) * 3 + (t < 0.22 ? 0 : t > 0.78 ? 2 : 1)] = 255;
      }
    }
    const body = await sharp(input, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer();
    const files = memoryStorage({ withDelete: true });
    const docs = new Map<string, MediaLike>();
    const images = await createResizer(
      {},
      {
        storage: files.storage,
        media: docMedia(docs),
        logger,
        profiles: {
          card: {
            mode: 'cover',
            width: 360,
            height: 270,
            formats: ['webp'],
          },
          gallery: {
            mode: 'inside',
            width: 360,
            height: 270,
            formats: ['webp'],
          },
        },
        pipelines: {
          default: { beforeSteps: [(r) => r], steps: [(r) => r] },
        },
      },
    );
    const original = await images.uploadOriginal({
      body,
      visibility: 'private',
    });
    docs.set('listing', { id: 'listing', original, previews: [] });
    const results = (
      await images.ensure('listing', ['card', 'gallery'], {
        mode: 'inline',
      })
    ).results;
    for (const row of results) {
      assert.equal(row.status, 'created');
      const bytes = await files.storage.download(row.preview.storageRef);
      const { data, info } = await sharp(bytes)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const pixel = (x: number, y: number, channel: number) =>
        data[(y * info.width + x) * info.channels + channel];
      const right = info.width - 1;
      const bottom = info.height - 1;
      if (row.profile === 'card') {
        assert.deepEqual([info.width, info.height], [360, 270]);
        for (const x of [0, right]) {
          for (const y of [0, bottom]) {
            assert.ok(pixel(x, y, 1) > 235, 'crop reaches the edge');
          }
        }
      } else {
        assert.deepEqual(
          [info.width, info.height],
          portrait ? [144, 270] : [360, 126],
        );
        assert.ok(pixel(0, 0, 0) > 235);
        assert.ok(pixel(right, bottom, 2) > 235);
      }
    }
  }
});

test('an incomplete snapshot or malformed revision never schedules speculative work', async () => {
  const queue = new MemoryTaskQueue();
  const { images, file } = await world(queue);
  let dispatched = false;
  queue.add = async () => {
    dispatched = true;
    return { status: 'unconfirmed' };
  };
  for (const media of [
    { ...file, previews: undefined },
    { ...file, previews: {} },
    { ...file, original: { ...file.original, sourceRevision: 123 } },
  ]) {
    const { view, results: demand } = await images.readAndQueue(
      media as MediaLike,
      ['article'],
    );
    assert.deepEqual(view, [
      {
        profile: 'article',
        format: 'webp',
        status: 'unavailable',
        reason: 'projection',
      },
    ]);
    assert.equal(demand[0].status, 'failed');
  }
  assert.equal(dispatched, false);
});

test('invalid geometry, removed keys and the old factory shape fail at setup', async () => {
  const options = {
    logger,
    storage: memoryStorage().storage,
    media: docMedia(new Map()),
    profiles: { article: profiles.article },
  };
  for (const geometry of [
    { geometry: { mode: 'cover', width: 20, height: 10 } },
    { mode: 'width', width: 50 },
    { mode: 'height', height: 25 },
    { mode: 'inside' },
    { mode: 'cover', height: 25 },
    { mode: 'cover', width: 50 },
    { mode: 'inside', height: null },
    { mode: 'inside', width: 25, height: 0 },
    { mode: 'inside', width: 5.5 },
    { mode: 'inside', height: 5001 },
  ]) {
    await assert.rejects(
      createResizer(
        {},
        {
          ...options,
          profiles: {
            test: { ...geometry, formats: ['webp'] } as never,
          },
        },
      ),
      { code: 'RESIZE_CONFIG_INVALID' },
    );
  }
  // @ts-expect-error driver instances and profiles now belong to the second argument
  await assert.rejects(createResizer(options), /second argument/);
  // @ts-expect-error a global output list is not a setting: each profile has its own
  await assert.rejects(createResizer({ formats: ['webp'] }, options), {
    code: 'RESIZE_CONFIG_INVALID',
  });
  await assert.rejects(
    // @ts-expect-error an unknown key must fail even after merging defaults
    createResizer({ encode: { sharpen: { fit: true } } }, options),
    /`encode.sharpen.fit` is not a setting — use cover, inside/,
  );
});
