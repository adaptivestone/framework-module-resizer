// The profile processor through real byte storage and the mandatory atomic media contract.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import sharp from 'sharp';
import type { LoadedMedia } from './contracts/media.ts';
import { SharpDecoder } from './decoders/sharp.ts';
import { rasterToSharp, sharpToRaster } from './engines/sharpRaster.ts';
import { ResizeMediaError } from './errors.ts';
import { processorOf } from './resizer.ts';
import {
  type docMedia,
  MemoryTaskQueue,
  refKey,
  silentLogger,
} from './testHelpers/fakes.ts';
import {
  createdRows,
  profileWorld,
  statuses,
} from './testHelpers/profileWorld.ts';
import type { ProfileCatalog } from './types.d.ts';

const body = await sharp({
  create: { width: 100, height: 80, channels: 3, background: '#ff0000' },
})
  .png()
  .toBuffer();
const profiles = {
  thumb: {
    mode: 'cover',
    width: 30,
    height: 30,
    formats: ['jpeg', 'webp'],
  },
  article: {
    mode: 'inside',
    width: 50,
    height: 40,
    formats: ['webp'],
  },
} as const satisfies ProfileCatalog;

/** Like a database: every load is a copy, so a write shows only in the next load. */
const copies = (store: ReturnType<typeof docMedia>) => ({
  ...store,
  loadMedia: async (id: string) => structuredClone(await store.loadMedia(id)),
});

async function imageOf(
  world: Awaited<ReturnType<typeof profileWorld>>,
  row: { storageRef: unknown },
) {
  const bytes = world.files.get(refKey(row.storageRef));
  assert.ok(bytes);
  return sharp(bytes).metadata();
}

test('a throwing warning logger cannot turn a decodable format mismatch into a retry', async (t) => {
  const fallback = t.mock.method(console, 'warn', () => {});
  const { images, doc } = await profileWorld({
    body,
    logger: {
      info() {},
      error() {},
      warn() {
        throw new Error('logger unavailable');
      },
    },
  });
  assert.ok(doc.original);
  doc.original.format = 'jpeg'; // the actual bytes are PNG
  assert.ok((await images.ensure('m', 'preview')).ready);
  assert.match(
    String(fallback.mock.calls[0].arguments[0]),
    /stored as 'jpeg'.*'png'/,
  );
});

test('a stored format that is not the format of the bytes is logged once, and the bytes decide', async () => {
  const said = (stored: string, actual: string) => [
    `resize ensure: media m is stored as '${stored}' but its bytes are '${actual}'; rendering it as '${actual}'`,
  ];
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"/>',
  );
  for (const [bytes, stored, lines] of [
    [body, 'jpeg', said('jpeg', 'png')],
    [body, 'svg', said('svg', 'png')],
    [svg, 'png', said('png', 'svg')],
    // Formats that Sharp has under another name, or not at all.
    [body, 'jpg', said('jpg', 'png')],
    [body, 'pdf', said('pdf', 'png')],
    [body, 'png', []],
    // Imported data without a usable format.
    [body, undefined, []],
    [body, '', []],
    [body, 42, []],
  ] as const) {
    const warnings: string[] = [];
    const { images, doc } = await profileWorld({
      body: bytes,
      logger: {
        info() {},
        error() {},
        warn: (line: string) => {
          warnings.push(line);
        },
      },
    });
    assert.ok(doc.original);
    doc.original.format = stored as string;
    assert.ok((await images.ensure('m', 'preview')).ready, String(stored));
    assert.deepEqual(warnings, lines, String(stored));
  }
});

test('inline ensure commits every named recipe and a repeat does no byte work', async () => {
  const world = await profileWorld({ body, profiles });
  let downloads = 0;
  const download = world.storage.download;
  world.storage.download = async (...args) => {
    downloads++;
    return download(...args);
  };
  const result = (
    await world.images.ensure('m', ['thumb', 'article'], {
      mode: 'inline',
    })
  ).results;
  assert.deepEqual(statuses(result), ['created', 'created', 'created']);
  assert.equal(downloads, 1);
  for (const row of createdRows(result)) {
    const info = await imageOf(world, row);
    assert.deepEqual(
      [info.width, info.height],
      [row.actualWidth, row.actualHeight],
    );
    assert.equal(row.sourceRevision, world.doc.original?.sourceRevision);
    assert.ok(
      row.identity && row.encodeSig && row.profileStamp && row.generation,
    );
    assert.ok(row.bytes && row.createdAt instanceof Date);
    for (const removed of [
      'filters',
      'requestedWidth',
      'requestedHeight',
      'fit',
    ]) {
      assert.equal(Object.hasOwn(row, removed), false);
    }
  }
  assert.deepEqual(
    statuses(
      (await world.images.ensure('m', ['thumb'], { mode: 'inline' })).results,
    ),
    ['alreadyReady', 'alreadyReady'],
  );
  assert.equal(downloads, 1);
});

for (const kind of ['uint8', 'arrayBuffer', 'crossRealm'] as const) {
  test(`the source driver may return ${kind} bytes`, async () => {
    const world = await profileWorld({ body });
    const bytes =
      kind === 'uint8'
        ? Uint8Array.from(body)
        : kind === 'arrayBuffer'
          ? Uint8Array.from(body).buffer
          : vm.runInNewContext('Uint8Array.from(input)', { input: [...body] });
    world.storage.download = async () => bytes as Buffer;
    assert.deepEqual(
      statuses(
        (await world.images.ensure('m', ['preview'], { mode: 'inline' }))
          .results,
      ),
      ['created'],
    );
  });
}

test('a driver returning no bytes reports its contract failure and uploads no previews', async () => {
  const world = await profileWorld({ body });
  world.storage.download = async () => undefined as never;
  const result = (
    await world.images.ensure('m', ['preview'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(result[0].status, 'failed');
  assert.equal(
    result[0].status === 'failed' && result[0].reason,
    'RESIZE_STORAGE_DOWNLOAD_INVALID',
  );
  assert.equal(world.doc.previews?.length, 0);
  assert.equal(world.files.size, 1);
});

test('an invalid preview locator fails its variant without committing it', async () => {
  const world = await profileWorld({ body });
  world.storage.upload = async () => null as never;
  const [result] = (
    await world.images.ensure('m', ['preview'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(
    result.status === 'failed' && result.reason,
    'RESIZE_PREVIEW_STORAGE_REF_INVALID',
  );
  assert.equal(world.doc.previews?.length, 0);
});

test('a malformed committed response is a final store-contract error', async () => {
  const info: string[] = [];
  const world = await profileWorld({
    body,
    logger: { ...silentLogger, info: (line) => info.push(line) },
    wrapMedia: (store) => ({
      ...store,
      commit: async () => ({ status: 'committed', stored: [], removed: [] }),
    }),
  });
  const [result] = (
    await world.images.ensure('m', ['preview'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(
    result.status === 'failed' && result.reason,
    'RESIZE_MEDIA_COMMIT_RESULT_INVALID',
  );
  assert.equal(result.status === 'failed' && result.retryable, false);
  assert.equal(info.length, 1);
  assert.match(
    info[0],
    /^resize: variant .+ of media m failed in \d+ ms \(Resizer 'default', pipeline 'default', format 'webp', code RESIZE_MEDIA_COMMIT_RESULT_INVALID\)$/,
  );
  assert.equal(
    world.deleted.length,
    0,
    'an unknown write outcome cannot authorize deletion',
  );
});

test('missing original dimensions are atomically backfilled without mutating a frozen snapshot', async () => {
  const world = await profileWorld({
    body,
    wrapMedia: (store) => ({
      ...store,
      loadMedia: async (id) => {
        const doc = await store.loadMedia(id);
        return doc
          ? (Object.freeze({
              ...doc,
              original: Object.freeze({ ...doc.original }),
              previews: Object.freeze([...doc.previews]),
            }) as unknown as LoadedMedia)
          : null;
      },
    }),
  });
  assert.ok(world.doc.original);
  delete world.doc.original.width;
  delete world.doc.original.height;
  assert.deepEqual(
    statuses(
      (await world.images.ensure('m', ['preview'], { mode: 'inline' })).results,
    ),
    ['created'],
  );
  assert.deepEqual(
    [world.doc.original.width, world.doc.original.height],
    [100, 80],
  );
});

test('measuring a missing dimension can prove all or part of an inline request ready', async () => {
  const { images, doc } = await profileWorld({ body, profiles });
  const inline = { mode: 'inline' } as const;
  const [article] = createdRows(
    (await images.ensure('m', ['article'], inline)).results,
  );
  assert.ok(doc.original);
  for (const mixed of [false, true]) {
    delete doc.original.width;
    const result = (
      await images.ensure(
        'm',
        mixed ? ['article', 'thumb'] : ['article'],
        inline,
      )
    ).results;
    assert.deepEqual(
      statuses(result),
      mixed ? ['alreadyReady', 'created', 'created'] : ['alreadyReady'],
    );
    assert.equal(result[0].status, 'alreadyReady');
    assert.deepEqual(result[0].preview.storageRef, article.storageRef);
    assert.equal(doc.original.width, 100);
  }
});

test('display orientation drives profile geometry and previews omit EXIF', async () => {
  const oriented = await sharp(body)
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const world = await profileWorld({
    body: oriented,
    profiles: {
      portrait: { mode: 'inside', width: 40, formats: ['jpeg'] },
    },
  });
  assert.deepEqual(
    [world.doc.original?.width, world.doc.original?.height],
    [80, 100],
  );
  const [row] = createdRows(
    (await world.images.ensure('m', ['portrait'], { mode: 'inline' })).results,
  );
  const metadata = await imageOf(world, row);
  assert.deepEqual([metadata.width, metadata.height], [40, 50]);
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.orientation, undefined);
});

test('one refused variant does not discard another format that succeeds', async () => {
  const world = await profileWorld({
    body,
    profiles,
    pipelines: {
      default: {
        steps: [
          (r, meta) => {
            if (meta.variant.format === 'jpeg') {
              throw new ResizeMediaError('no JPEG', {
                code: 'RESIZE_SOURCE_DAMAGED',
                retryable: false,
              });
            }
            return r;
          },
        ],
      },
    },
  });
  const result = (await world.images.ensure('m', ['thumb'], { mode: 'inline' }))
    .results;
  assert.deepEqual(statuses(result), ['failed', 'created']);
  assert.equal(result[0].status === 'failed' && result[0].retryable, false);
  assert.equal(world.doc.previews?.length, 1);
  assert.equal(world.doc.previews?.[0].format, 'webp');
});

test('pipeline results are validated and a Sharp instance is a setup failure', async () => {
  const world = await profileWorld({
    body,
    pipelines: { default: { steps: [() => sharp(body) as never] } },
  });
  const [result] = (
    await world.images.ensure('m', ['preview'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(result.status, 'failed');
  assert.equal(
    result.status === 'failed' && result.reason,
    'RESIZE_PIPELINE_STEP_INVALID',
  );
  assert.equal(world.files.size, 1);
});

test('a cut source has a final media failure before any variant or preview upload', async () => {
  const jpeg = await sharp({
    create: {
      width: 100,
      height: 80,
      channels: 3,
      background: 'red',
      noise: { type: 'gaussian', mean: 128, sigma: 30 },
    },
  })
    .jpeg()
    .toBuffer();
  const world = await profileWorld({ body: jpeg });
  world.storage.download = async () =>
    jpeg.subarray(0, Math.floor(jpeg.length / 2));
  // Without a known byte count mismatch, the decoder can give its final verdict on damage.
  assert.ok(world.doc.original);
  delete world.doc.original.size;
  // Whatever format is stored: the bytes are a JPEG.
  for (const format of ['jpeg', 'jpg', 'pdf', undefined]) {
    world.doc.original.format = format;
    const [result] = (
      await world.images.ensure('m', ['preview'], {
        mode: 'inline',
      })
    ).results;
    assert.equal(result.status, 'failed');
    assert.equal(
      result.status === 'failed' && result.reason,
      'RESIZE_SOURCE_DAMAGED',
    );
    assert.equal(result.status === 'failed' && result.retryable, false);
  }
  assert.equal(world.doc.previews?.length, 0);
});

test('a TIFF with more channels than a raster holds is RESIZE_SOURCE_DECODE_FAILED, retryable', async () => {
  const [width, height] = [12, 8];
  const extra = () => Buffer.alloc(width * height, 90);
  const tiff = await sharp(Buffer.alloc(width * height * 3, 40), {
    raw: { width, height, channels: 3 },
  })
    .joinChannel([extra(), extra()], { raw: { width, height, channels: 1 } })
    .tiff({ compression: 'none' })
    .toBuffer();
  assert.equal((await sharp(tiff).metadata()).channels, 5);
  const world = await profileWorld({
    body: tiff,
    config: { upload: { formats: ['tiff'] } },
  });
  const [result] = (
    await world.images.ensure('m', ['preview'], { mode: 'inline' })
  ).results;
  assert.ok(result.status === 'failed');
  assert.deepEqual(
    [result.reason, result.retryable],
    ['RESIZE_SOURCE_DECODE_FAILED', true],
  );
  assert.equal(world.files.size, 1);
});

test('a source over its byte budget is rejected before the decoder sees it', async (t) => {
  const world = await profileWorld({
    body,
    config: { limits: { sourceBytes: body.length + 1 } },
  });
  const inspect = t.mock.method(SharpDecoder.prototype, 'inspect');
  world.storage.download = async () => Buffer.alloc(body.length + 2);
  const [result] = (
    await world.images.ensure('m', ['preview'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(
    result.status === 'failed' && result.reason,
    'RESIZE_SOURCE_TOO_LARGE',
  );
  assert.equal(inspect.mock.callCount(), 0);
});

test('queued delivery resolves catalog recipes and stored fresh coverage is idempotent', async () => {
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({ body, queue });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  const processor = processorOf(world.images);
  assert.equal((await processor.processTask(task)).rendered, 1);
  const before = world.files.size;
  assert.equal((await processor.processTask(task)).rendered, 0);
  assert.equal(world.files.size, before);
  assert.equal(world.images.read(world.doc, ['preview'])[0].status, 'ready');
});

for (const all of [false, true]) {
  test(`a competing commit covering ${all ? 'all' : 'part'} of a task checks remaining demand`, async () => {
    const queue = new MemoryTaskQueue();
    const names = ['article', 'thumb'];
    let first = true;
    const { images, doc } = await profileWorld({
      body,
      profiles,
      queue,
      wrapMedia: (store) => ({
        ...store,
        async commit(request) {
          if (first) {
            first = false;
            await images.ensure('m', all ? names : ['article'], {
              mode: 'inline',
            });
          }
          return store.commit(request);
        },
      }),
    });
    await images.ensure('m', names, { mode: 'queue' });
    const task = await queue.claim('default', 60000);
    assert.ok(task);
    const worker = processorOf(images);
    if (!all) {
      await assert.rejects(worker.processTask(task), {
        code: 'RESIZE_WORKER_INCOMPLETE',
        retryable: true,
      });
    }
    assert.equal((await worker.processTask(task)).rendered, all ? 0 : 2);
    assert.deepEqual(
      images.read(doc, names).map((v) => v.status),
      ['ready', 'ready', 'ready'],
    );
  });
}

for (const [change, uncover] of [
  [
    'replaces a preview the task found ready',
    async ({ build }: Awaited<ReturnType<typeof profileWorld>>) => {
      const other = await build({
        config: { encode: { formats: { jpeg: {}, webp: { quality: 20 } } } },
      });
      await other.ensure('m', ['article'], { mode: 'inline' });
    },
  ],
  [
    'stores another size for an original without one',
    async ({ doc }: Awaited<ReturnType<typeof profileWorld>>) => {
      Object.assign(doc.original ?? {}, { width: 80, height: 100 });
    },
  ],
] as const) {
  test(`a task is retried when another process ${change} during its render`, async () => {
    const queue = new MemoryTaskQueue();
    let before: (() => Promise<void>) | undefined;
    const world = await profileWorld({
      body,
      profiles,
      queue,
      wrapMedia: (store) => ({
        ...copies(store),
        async commit(request) {
          const run = before;
          before = undefined;
          await run?.();
          return store.commit(request);
        },
      }),
    });
    const { images, doc } = world;
    const names = ['article', 'thumb'];
    await images.ensure('m', names, { mode: 'queue' });
    if (change.startsWith('replaces')) {
      await images.ensure('m', ['article'], { mode: 'inline' });
    } else {
      delete doc.original?.width;
      delete doc.original?.height;
    }
    const task = await queue.claim('default', 60000);
    assert.ok(task);
    before = () => uncover(world);
    const worker = processorOf(images);
    await assert.rejects(worker.processTask(task), {
      code: 'RESIZE_WORKER_INCOMPLETE',
      retryable: true,
    });
    await worker.processTask(task);
    assert.deepEqual(
      images.read(doc, names).map((v) => v.status),
      ['ready', 'ready', 'ready'],
    );
  });
}

test('an observer that changes the row it gets does not fail the task', async () => {
  const queue = new MemoryTaskQueue();
  const { images } = await profileWorld({
    body,
    profiles,
    queue,
    wrapMedia: copies,
  });
  images.hook('onPreviewGenerated', (preview) => {
    delete preview.encodeSig;
    delete preview.origin;
  });
  await images.ensure('m', ['article', 'thumb'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  assert.deepEqual(await processorOf(images).processTask(task), {
    rendered: 3,
  });
});

test('an inline call makes the rest again when another writer stored one of its previews first', async () => {
  let before: (() => Promise<void>) | undefined;
  let broken = 0;
  const world = await profileWorld({
    body,
    profiles: {
      broken: { mode: 'inside', width: 20, pipeline: 'broken' },
      ...profiles,
    },
    pipelines: {
      default: {},
      broken: {
        steps: [
          () => {
            broken++;
            throw new Error('broken step');
          },
        ],
      },
    },
    wrapMedia: (store) => ({
      ...copies(store),
      async commit(request) {
        const run = before;
        before = undefined;
        await run?.();
        return store.commit(request);
      },
    }),
  });
  const { images, doc, build } = world;
  const other = await build();
  before = async () => {
    await other.ensure('m', 'article', { mode: 'inline' });
  };
  const report = await images.ensure('m', ['broken', 'article', 'thumb'], {
    mode: 'inline',
  });
  assert.deepEqual(
    report.results.map((r) => [r.profile, r.format, r.status]),
    [
      ['broken', 'webp', 'failed'],
      ['article', 'webp', 'alreadyReady'],
      ['thumb', 'jpeg', 'created'],
      ['thumb', 'webp', 'created'],
    ],
  );
  assert.equal(broken, 1, 'a preview that failed is not made again');
  assert.deepEqual(
    images.read(doc, ['article', 'thumb']).map((v) => v.status),
    ['ready', 'ready', 'ready'],
  );
});

test('an inline call makes the rest again also when another pipeline was invalidated meanwhile', async () => {
  let before: (() => Promise<void>) | undefined;
  const { images, build } = await profileWorld({
    body,
    profiles: {
      ...profiles,
      other: { mode: 'inside', width: 20, pipeline: 'other' },
    },
    pipelines: { default: {}, other: {} },
    wrapMedia: (store) => ({
      ...copies(store),
      async commit(request) {
        const run = before;
        before = undefined;
        await run?.();
        return store.commit(request);
      },
    }),
  });
  const writer = await build();
  before = async () => {
    await writer.ensure('m', 'article', { mode: 'inline' });
    await writer.invalidate({ mediaId: 'm', pipeline: 'other' });
  };
  const { results } = await images.ensure('m', ['article', 'thumb', 'other'], {
    mode: 'inline',
  });
  assert.deepEqual(
    results.map((r) => [r.profile, r.format, r.status]),
    [
      ['article', 'webp', 'alreadyReady'],
      ['thumb', 'jpeg', 'created'],
      ['thumb', 'webp', 'created'],
      ['other', 'webp', 'superseded'],
    ],
  );
});

test('an inline call does not render again when no other writer explains the refusal', async () => {
  const { images, files } = await profileWorld({
    body,
    profiles,
    wrapMedia: (store) => ({
      ...copies(store),
      commit: async () => ({ status: 'superseded', stored: [], removed: [] }),
    }),
  });
  const stored = files.size;
  const { results } = await images.ensure('m', ['article', 'thumb'], {
    mode: 'inline',
  });
  assert.deepEqual(statuses(results), Array(3).fill('superseded'));
  assert.equal(files.size - stored, 3);
});

test('an entry without a preview says why, and whether to try again', async () => {
  const refusal = { status: 'superseded' as 'superseded' | 'gone' };
  const { images, doc } = await profileWorld({
    body,
    wrapMedia: (store) => ({
      ...store,
      commit: async () => ({ ...refusal, stored: [], removed: [] }),
    }),
  });
  const entry = async (mediaId: string) => {
    const call = images.ensure(mediaId, 'preview', { mode: 'inline' });
    const [{ profile, format, ...rest }] = (await call).results;
    assert.deepEqual([profile, format], ['preview', 'webp']);
    return rest;
  };
  const status = 'superseded';
  const retryable = false;
  assert.deepEqual(await entry('m'), { status, reason: status, retryable });
  refusal.status = 'gone';
  assert.deepEqual(await entry('m'), { status, reason: 'gone', retryable });
  assert.deepEqual(await entry('no'), { status, reason: 'gone', retryable });
  doc.original = undefined;
  assert.deepEqual(await entry('m'), {
    status: 'failed',
    reason: 'RESIZE_NO_ORIGINAL',
    retryable,
  });
});

test('ensure refuses a missing media id, an unknown mode, and a store that returns another media', async () => {
  const { images } = await profileWorld({
    body,
    wrapMedia: (store) => ({ ...store, loadMedia: () => store.loadMedia('m') }),
  });
  const refused = (message: string) => ({
    code: 'RESIZE_SETUP',
    message,
    retryable: false,
  });
  const usage = 'resize ensure needs a media id and mode inline or queue';
  for (const [mediaId, mode, message] of [
    ['', 'inline', usage],
    ['m', 'later', usage],
    ['other', 'inline', 'resize: store returned another media id'],
  ]) {
    await assert.rejects(
      images.ensure(mediaId, 'preview', { mode: mode as 'inline' }),
      refused(message),
    );
  }
});

test('an inline call logs why it could not load the media again after a refusal', async () => {
  const down = new Error('the primary is down');
  const logged: unknown[] = [];
  let loads = 0;
  const { images } = await profileWorld({
    body,
    profiles,
    logger: {
      info() {},
      warn() {},
      error: (...args: unknown[]) => logged.push(args),
    },
    wrapMedia: (store) => ({
      ...store,
      commit: async () => ({ status: 'superseded', stored: [], removed: [] }),
      loadMedia: async (id) => {
        loads++;
        if (loads > 1) {
          throw down;
        }
        return store.loadMedia(id);
      },
    }),
  });
  const { results } = await images.ensure('m', 'article', { mode: 'inline' });
  assert.deepEqual(statuses(results), ['superseded']);
  assert.deepEqual(logged, [['resize: media.loadMedia failed', down]]);
});

for (const [what, mode, meanwhile] of [
  [
    'another writer stored one of them first',
    'inline',
    ({ build }: Awaited<ReturnType<typeof profileWorld>>) =>
      build().then((other) => other.ensure('m', 'article', { mode: 'inline' })),
  ],
  [
    'another writer stored one of them first',
    'queue',
    ({ build }: Awaited<ReturnType<typeof profileWorld>>) =>
      build().then((other) => other.ensure('m', 'article', { mode: 'inline' })),
  ],
  [
    'the document was deleted',
    'inline',
    async ({ docs }: Awaited<ReturnType<typeof profileWorld>>) =>
      docs.delete('m'),
  ],
] as const) {
  test(`the preview hooks name the media and every file no row names when ${what} (${mode})`, async () => {
    const queue = new MemoryTaskQueue();
    let before: (() => Promise<unknown>) | undefined;
    const world = await profileWorld({
      body,
      profiles,
      queue,
      wrapMedia: (store) => ({
        ...copies(store),
        async commit(request) {
          const run = before;
          before = undefined;
          await run?.();
          return store.commit(request);
        },
      }),
    });
    const { images, docs, doc, files } = world;
    const calls: [name: string, mediaId: string, ref: string][] = [];
    for (const name of ['onPreviewGenerated', 'onPreviewReplaced'] as const) {
      images.hook(name, (row, { mediaId }) =>
        calls.push([name, mediaId, refKey(row.storageRef)]),
      );
    }
    before = () => meanwhile(world);
    const { results } = await images.ensure('m', ['article', 'thumb'], {
      mode,
    });
    if (mode === 'queue') {
      const task = await queue.claim('default', 60000);
      assert.ok(task);
      const worker = processorOf(images);
      await assert.rejects(worker.processTask(task));
      await worker.processTask(task);
    }
    const refs = (name: string) =>
      calls.filter((call) => call[0] === name).map((call) => call[2]);
    assert.ok(calls.every(([, mediaId]) => mediaId === 'm'));
    assert.equal(refs('onPreviewReplaced').length, 3);
    const rows = docs.has('m') ? (doc.previews ?? []) : [];
    const named = [doc.original, ...rows].map((row) => refKey(row?.storageRef));
    assert.deepEqual(
      [...named, ...refs('onPreviewReplaced')].sort(),
      [...files.keys()].sort(),
    );
    // The other writer's preview is its own event.
    assert.equal(refs('onPreviewGenerated').length, rows.length && 2);
    assert.equal(results.length, 3);
  });
}

test('a merged task keeps local recipes in either order and reports unmatched demand after writing', async () => {
  for (const order of ['first', 'last', 'unmatched']) {
    const queue = new MemoryTaskQueue();
    const { images, doc } = await profileWorld({ body, profiles, queue });
    await images.ensure('m', ['article', 'thumb'], { mode: 'queue' });
    const task = await queue.claim('default', 60000);
    assert.ok(task);
    const current = task.previews.find((v) => v.profile === 'article');
    assert.ok(current);
    const foreign = { ...current, recipe: 'old-recipe' };
    const worker = processorOf(images);
    if (order === 'unmatched') {
      const previews = [foreign, ...task.previews.filter((v) => v !== current)];
      await assert.rejects(worker.processTask({ ...task, previews }), {
        code: 'RESIZE_SIZE_INVALID',
      });
      assert.equal(images.read(doc, ['article'])[0].status, 'missing');
    } else {
      const previews =
        order === 'first'
          ? [foreign, ...task.previews]
          : [...task.previews, foreign];
      assert.equal(
        (await worker.processTask({ ...task, previews })).rendered,
        3,
      );
      assert.equal(images.read(doc, ['article'])[0].status, 'ready');
    }
    assert.deepEqual(
      images.read(doc, ['thumb']).map((v) => v.status),
      ['ready', 'ready'],
    );
  }
});

test('a forged transport geometry cannot change a compiled profile', async () => {
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({ body, queue });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  Object.assign(task.previews[0], { geometry: { mode: 'inside', width: 1 } });
  await processorOf(world.images).processTask(task);
  assert.equal(world.doc.previews?.[0].actualWidth, 32);
});

test('a queued task for a deleted media completes without downloading', async () => {
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({ body, queue });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  world.docs.delete('m');
  world.storage.download = async () => {
    throw Error('must not download');
  };
  assert.equal((await processorOf(world.images).processTask(task)).rendered, 0);
});

test('a superseded queued source is a no-op rather than rendering new bytes under an old demand', async () => {
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({ body, queue });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  assert.ok(world.doc.original);
  world.doc.original.sourceRevision = 'replacement';
  world.storage.download = async () => {
    throw Error('must not download');
  };
  assert.equal((await processorOf(world.images).processTask(task)).rendered, 0);
});

test('a queued task whose original was removed completes, so it does not hold back the next original', async () => {
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({ body, queue });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  const { original } = world.doc;
  assert.ok(original);
  const processor = processorOf(world.images);
  // `{}` is what a hydrated Mongoose document gives for a removed original.
  for (const removed of [undefined, null, {}]) {
    world.doc.original = removed as typeof original;
    assert.equal((await processor.processTask(task)).rendered, 0);
  }
  // Not removed but broken: its revision is still the one the task asks for.
  world.doc.original = {
    sourceRevision: original.sourceRevision,
  } as typeof original;
  await assert.rejects(processor.processTask(task), {
    code: 'RESIZE_NO_ORIGINAL',
    retryable: false,
  });
});

test('invalidation supersedes an old delivery even when every in-flight variant fails', async () => {
  let entered = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({
    body,
    queue,
    pipelines: {
      default: {
        steps: [
          async () => {
            entered();
            await held;
            throw new ResizeMediaError('old rejected pixels', {
              code: 'RESIZE_SOURCE_DAMAGED',
              retryable: false,
            });
          },
        ],
      },
    },
  });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  const working = processorOf(world.images).processTask(task);
  await started;
  await world.images.invalidate({ mediaId: 'm' });
  release();
  assert.equal((await working).rendered, 0);
});

test('frame budgets are independent for named outputs', async () => {
  const stack = Buffer.concat([
    Buffer.alloc(20 * 20 * 3, 255),
    Buffer.alloc(20 * 20 * 3, 128),
    Buffer.alloc(20 * 20 * 3),
  ]);
  const animation = await sharp(stack, {
    raw: { width: 20, height: 60, channels: 3, pageHeight: 20 },
  })
    .gif({ delay: [100, 200, 300] })
    .toBuffer();
  const world = await profileWorld({
    body: animation,
    config: { animated: true, limits: { sourcePixels: 1300 } },
    profiles: Object.fromEntries(
      [10, 25, 30].map((width) => [
        `w${width}`,
        {
          mode: 'inside',
          width,
          upscale: true,
          formats: ['webp'],
        },
      ]),
    ),
  });
  const rows = createdRows(
    (await world.images.ensure('m', ['w10', 'w25', 'w30'], { mode: 'inline' }))
      .results,
  );
  const counts = await Promise.all(
    rows.map(async (row) => {
      const bytes = world.files.get(refKey(row.storageRef));
      assert.ok(bytes);
      return (await sharp(bytes, { animated: true }).metadata()).pages ?? 1;
    }),
  );
  assert.deepEqual(counts, [3, 2, 1]);
});

test('upload and adoption allow a longer animation and render only the frames within the budget', async () => {
  const body = await sharp(
    Buffer.concat([0, 120, 255].map((value) => Buffer.alloc(300, value))),
    {
      raw: { width: 10, height: 30, channels: 3, pageHeight: 10 },
    },
  )
    .webp({ delay: [110, 120, 130], lossless: true })
    .toBuffer();
  const world = await profileWorld({
    body,
    config: { animated: true, limits: { sourcePixels: 200 } },
  });
  const { images, doc } = world;
  assert.ok(doc.original);
  const adopted = await images.adoptOriginal({
    storageRef: doc.original.storageRef,
  });
  assert.deepEqual([adopted.width, adopted.height], [10, 10]);
  const [row] = createdRows((await images.ensure('m', 'preview')).results);
  const meta = await imageOf(world, row);
  assert.equal(meta.pages, 2);
  assert.deepEqual(meta.delay, [110, 120]);
});

test('SVG profiles render at the required density and beforeSteps receive source-unit scaling', async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="red"/></svg>',
  );
  const seen: number[][] = [];
  const world = await profileWorld({
    body: svg,
    profiles: {
      banner: {
        mode: 'inside',
        width: 100,
        upscale: true,
        formats: ['webp'],
      },
    },
    pipelines: {
      default: {
        beforeSteps: [
          (r, meta) => {
            seen.push([r.info.width, r.info.height, meta.scale]);
            return r;
          },
        ],
      },
    },
  });
  const [row] = createdRows(
    (await world.images.ensure('m', ['banner'], { mode: 'inline' })).results,
  );
  assert.deepEqual(seen, [[100, 50, 5]]);
  assert.deepEqual([row.actualWidth, row.actualHeight], [100, 50]);
  const bytes = world.files.get(refKey(row.storageRef));
  assert.ok(bytes);
  assert.equal((await sharp(bytes).metadata()).format, 'webp');
  assert.equal(world.doc.original?.contentType, 'image/svg+xml');
});

test('thin fractional SVGs retain their aspect ratio within the result-side cap', async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="0.6"><rect width="1000" height="0.6" fill="red"/></svg>',
  );
  const world = await profileWorld({
    body: svg,
    profiles: {
      strip: {
        mode: 'inside',
        height: 10,
        upscale: true,
        formats: ['webp'],
      },
    },
  });
  const [row] = createdRows(
    (await world.images.ensure('m', ['strip'], { mode: 'inline' })).results,
  );
  assert.deepEqual([row.actualWidth, row.actualHeight], [5000, 3]);
});

test('a beforeStep growing the processed source beyond the pixel budget fails before any preview upload', async () => {
  const world = await profileWorld({
    body,
    config: { limits: { sourcePixels: 10000 } },
    pipelines: {
      default: {
        beforeSteps: [
          async (r) =>
            sharpToRaster(rasterToSharp(r).resize(200, 100, { fit: 'fill' })),
        ],
      },
    },
  });
  const [result] = (
    await world.images.ensure('m', ['preview'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(
    result.status === 'failed' && result.reason,
    'RESIZE_SOURCE_TOO_LARGE',
  );
  assert.equal(result.status === 'failed' && result.retryable, false);
  assert.equal(world.files.size, 1);
});
