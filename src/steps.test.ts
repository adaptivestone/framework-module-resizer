// Pipeline steps through profile ensure and queued compiled delivery.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import sharp from 'sharp';
import type { Raster } from './contracts/decoder.ts';
import { rasterToSharp, sharpToRaster } from './engines/sharpRaster.ts';
import { processorOf } from './resizer.ts';
import { MemoryTaskQueue, refKey } from './testHelpers/fakes.ts';
import {
  createdRows,
  profileWorld,
  statuses,
} from './testHelpers/profileWorld.ts';
import type { ProfileCatalog } from './types.d.ts';

sharp.concurrency(1); // so a slow chain holds one thread until it is stopped

const photo = async (width = 200, height = 100) =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();
const profiles = {
  card: {
    mode: 'inside',
    width: 100,
    height: 50,
    formats: ['jpeg', 'webp'],
  },
} as const satisfies ProfileCatalog;
const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('steps receive stored media, source and compiled profile metadata', async () => {
  const seen: unknown[] = [];
  const world = await profileWorld({
    body: await photo(),
    profiles,
    pipelines: {
      default: {
        steps: [
          (r, meta) => {
            seen.push([
              meta.media.id,
              meta.source.width,
              meta.variant.profile,
              meta.variant.format,
              meta.signal,
            ]);
            return r;
          },
        ],
      },
    },
  });
  await world.images.ensure('m', ['card'], { mode: 'inline' });
  assert.deepEqual(seen, [
    ['m', 200, 'card', 'jpeg', undefined],
    ['m', 200, 'card', 'webp', undefined],
  ]);
});

test('each format owns its pixel copy and its complete ArrayBuffer', async () => {
  const seen: number[] = [];
  const world = await profileWorld({
    body: await photo(),
    profiles,
    pipelines: {
      default: {
        steps: [
          (r) => {
            seen.push(r.data[0]);
            assert.equal(r.data.buffer.byteLength, r.data.byteLength);
            r.data.fill(0);
            return r;
          },
        ],
      },
    },
  });
  await world.images.ensure('m', ['card'], { mode: 'inline' });
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  assert.ok(seen[0] > 0);
});

test('steps run sequentially and may explicitly resize their own output', async () => {
  const order: string[] = [];
  const world = await profileWorld({
    body: await photo(),
    pipelines: {
      default: {
        steps: [
          async (r) => {
            order.push('first');
            return sharpToRaster(
              rasterToSharp(r).resize(12, 9, { fit: 'fill' }),
            );
          },
          (r) => {
            order.push('second');
            assert.deepEqual([r.info.width, r.info.height], [12, 9]);
            return r;
          },
        ],
      },
    },
  });
  const [row] = createdRows(
    (await world.images.ensure('m', ['preview'], { mode: 'inline' })).results,
  );
  assert.deepEqual(order, ['first', 'second']);
  assert.deepEqual([row.actualWidth, row.actualHeight], [12, 9]);
});

test('beforeSteps run once and their geometry is used to plan every named output', async () => {
  let before = 0;
  const seen: number[] = [];
  const world = await profileWorld({
    body: await photo(),
    profiles,
    pipelines: {
      default: {
        beforeSteps: [
          async (r) => {
            before++;
            return sharpToRaster(
              rasterToSharp(r).extract({
                left: 0,
                top: 0,
                width: 80,
                height: 80,
              }),
            );
          },
        ],
        steps: [
          (r) => {
            seen.push(r.info.width);
            return r;
          },
        ],
      },
    },
  });
  const rows = createdRows(
    (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
  );
  assert.equal(before, 1);
  assert.deepEqual(seen, [50, 50]);
  assert.deepEqual(
    rows.map((row) => [row.actualWidth, row.actualHeight]),
    [
      [50, 50],
      [50, 50],
    ],
  );
});

for (const [name, output] of [
  ['Buffer', Buffer.alloc(1)],
  ['Sharp', sharp(Buffer.alloc(1))],
  [
    'invalid raster',
    { data: Buffer.alloc(1), info: { width: 2, height: 2, channels: 3 } },
  ],
] as const) {
  test(`a step returning ${name} reports a per-variant contract failure`, async () => {
    const world = await profileWorld({
      body: await photo(),
      pipelines: { default: { steps: [() => output as never] } },
    });
    const [result] = (
      await world.images.ensure('m', ['preview'], {
        mode: 'inline',
      })
    ).results;
    assert.equal(
      result.status === 'failed' && result.reason,
      'RESIZE_PIPELINE_STEP_INVALID',
    );
    assert.equal(world.doc.previews?.length, 0);
  });
}

test('transparency added by a step is flattened according to the requested encoder', async () => {
  const world = await profileWorld({
    body: await photo(),
    profiles,
    pipelines: {
      default: {
        steps: [async (r) => sharpToRaster(rasterToSharp(r).ensureAlpha(0))],
      },
    },
  });
  const rows = createdRows(
    (await world.images.ensure('m', ['card'], { mode: 'inline' })).results,
  );
  for (const row of rows) {
    const bytes = world.files.get(refKey(row.storageRef));
    assert.ok(bytes);
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.hasAlpha, row.format === 'webp');
  }
});

// One after the other: libvips keeps one error buffer, so two chains stopped at once mix their lines.
describe('a Sharp chain that takes longer than limits.processingTimeoutSeconds', () => {
  /** Ensure `profiles` of a photo through `step`: on one thread a blur(400) of it takes some 5 s. */
  async function ensured(
    step: (r: Raster) => Promise<Raster>,
    widths: Record<string, number>,
  ) {
    const warnings: string[] = [];
    const world = await profileWorld({
      body: await photo(1000, 500),
      profiles: Object.fromEntries(
        Object.entries(widths).map(([name, width]) => [
          name,
          { mode: 'inside', width, formats: ['webp'] },
        ]),
      ),
      config: { limits: { processingTimeoutSeconds: 1 } },
      logger: {
        info() {},
        error() {},
        warn: (...args) => {
          warnings.push(String(args));
        },
      },
      pipelines: { default: { steps: [step] } },
    });
    const { results } = await world.images.ensure('m', Object.keys(widths), {
      mode: 'inline',
    });
    return { statuses: statuses(results), warnings };
  }

  test('a slow step is stopped, and another output of the call succeeds', async () => {
    const { statuses, warnings } = await ensured(
      (r) => sharpToRaster(rasterToSharp(r).blur(r.info.width > 100 ? 400 : 1)),
      { large: 1000, small: 40 },
    );
    assert.deepEqual(statuses, ['failed', 'created']);
    assert.ok(warnings.some((line) => /timeout/.test(line)));
  });

  test('the second chain of a step is stopped too', async () => {
    const { statuses, warnings } = await ensured(
      async (r) => {
        const first = await sharpToRaster(rasterToSharp(r).blur(1));
        return sharpToRaster(rasterToSharp(first).blur(400));
      },
      { large: 1000 },
    );
    assert.deepEqual(statuses, ['failed']);
    assert.ok(warnings.some((line) => /timeout/.test(line)));
  });
});

test('queued steps receive the worker stop signal', async () => {
  const entered = deferred(),
    release = deferred();
  const stop = new AbortController();
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({
    body: await photo(),
    queue,
    pipelines: {
      default: {
        steps: [
          async (r, meta) => {
            assert.equal(meta.signal, stop.signal);
            assert.equal('ctx' in meta, false);
            entered.resolve();
            await release.promise;
            assert.equal(meta.signal?.aborted, true);
            return r;
          },
        ],
      },
    },
  });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  const working = processorOf(world.images).processTask(task, {
    stop: stop.signal,
  });
  await entered.promise;
  stop.abort();
  release.resolve();
  await working;
  assert.equal(world.doc.previews?.length, 1);
});

test('a detached delivery does not upload or commit a step that finishes after the stop deadline', async () => {
  const entered = deferred(),
    release = deferred();
  const detached = new AbortController();
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({
    body: await photo(),
    queue,
    pipelines: {
      default: {
        steps: [
          async (r) => {
            entered.resolve();
            await release.promise;
            return r;
          },
        ],
      },
    },
  });
  await world.images.ensure('m', ['preview'], { mode: 'queue' });
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  const working = processorOf(world.images).processTask(task, {
    detached: detached.signal,
  });
  await entered.promise;
  detached.abort();
  release.resolve();
  await assert.rejects(working, { code: 'RESIZE_WORKER_INCOMPLETE' });
  assert.equal(world.files.size, 1);
  assert.deepEqual(world.doc.previews, []);
});
