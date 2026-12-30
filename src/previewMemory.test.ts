import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { DecodeBox, Raster, RenderOptions } from './contracts/decoder.ts';
import type { EngineCallOptions, ResizeRequest } from './contracts/engine.ts';
import type { Pipeline } from './contracts/pipeline.ts';
import { SharpDecoder } from './decoders/sharp.ts';
import { SharpEngine } from './engines/sharp.ts';
import { type ResizeError, ResizeMediaError } from './errors.ts';
import { rasterToSharp, sharpToRaster } from './pipeline.ts';
import { validateResizeConfig } from './resizeConfig.ts';
import { processorOf } from './resizer.ts';
import { MemoryTaskQueue } from './testHelpers/fakes.ts';
import { fakePdf, TestPdfDecoder } from './testHelpers/pdfDecoder.ts';
import { profileWorld } from './testHelpers/profileWorld.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type { ProfileCatalog } from './types.d.ts';

const FRAMES = 8;
const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
/** 100×100, 8 frames, each of another colour. */
const gif = await sharp(
  Buffer.concat(
    Array.from({ length: FRAMES }, (_, i) =>
      Buffer.alloc(100 * 100 * 3, i * 30),
    ),
  ),
  { raw: { width: 100, height: 100 * FRAMES, channels: 3, pageHeight: 100 } },
)
  .gif({ delay: Array(FRAMES).fill(100) })
  .toBuffer();

class CountingDecoder extends SharpDecoder {
  readonly frames: number[] = [];
  override render(bytes: Buffer, box: DecodeBox, opts: RenderOptions) {
    this.frames.push(opts.frames);
    return super.render(bytes, box, opts);
  }
}

const profiles = {
  moving: { mode: 'inside', width: 50, formats: ['webp'] },
  still: { mode: 'inside', width: 50, formats: ['jpeg'] },
  both: { mode: 'inside', width: 50, formats: ['webp', 'jpeg'] },
} as const satisfies ProfileCatalog;

/** `[status, reason, retryable]` of each result. */
async function outcomes(
  world: Awaited<ReturnType<typeof profileWorld>>,
  names: string[],
) {
  const { results } = await world.images.ensure('m', names, { mode: 'inline' });
  return results.map((row) =>
    row.status === 'failed'
      ? [row.status, row.reason, row.retryable]
      : [row.status],
  );
}
const refused = ['failed', 'RESIZE_SOURCE_TOO_LARGE', false];

// The frames at the source's size and at the preview's, four bytes a pixel.
const MOVING_BYTES = 4 * FRAMES * (100 * 100 + 50 * 50);

test('limits.previewMemoryBytes refuses an animation before it is decoded and keeps its still sibling', async () => {
  const run = async (previewMemoryBytes: number, names: string[]) => {
    const decoder = new CountingDecoder();
    const world = await profileWorld({
      body: gif,
      profiles,
      decoders: [decoder],
      config: { animated: true, limits: { previewMemoryBytes } },
    });
    decoder.frames.length = 0;
    return { rows: await outcomes(world, names), frames: decoder.frames };
  };
  const both = ['moving', 'still'];
  assert.deepEqual(await run(MOVING_BYTES, both), {
    rows: [['created'], ['created']],
    frames: [FRAMES, 1],
  });
  assert.deepEqual(await run(MOVING_BYTES - 1, both), {
    rows: [refused, ['created']],
    frames: [1],
  });
  assert.deepEqual(await run(MOVING_BYTES - 1, ['both']), {
    rows: [refused, ['created']],
    frames: [1],
  });
  assert.deepEqual(await run(MOVING_BYTES - 1, ['moving']), {
    rows: [refused],
    frames: [],
  });
});

test('limits.previewMemoryBytes counts an enlarged output', async () => {
  const needed = 4 * (10 * 10 + 1000 * 1000);
  for (const [previewMemoryBytes, expected] of [
    [needed, ['created']],
    [needed - 1, refused],
  ] as const) {
    const world = await profileWorld({
      body: await png(10, 10),
      profiles: {
        big: { mode: 'inside', width: 1000, upscale: true, formats: ['jpeg'] },
      },
      config: { limits: { previewMemoryBytes } },
    });
    assert.deepEqual(await outcomes(world, ['big']), [expected]);
  }
});

test('limits.previewMemoryBytes counts a preview of the decoded size once', async () => {
  for (const [body, frames] of [
    [gif, FRAMES],
    [await png(100, 100), 1],
  ] as const) {
    const needed = 4 * frames * 100 * 100;
    for (const [previewMemoryBytes, expected] of [
      [needed, ['created']],
      [needed - 1, refused],
    ] as const) {
      const world = await profileWorld({
        body,
        profiles: { own: { mode: 'inside', width: 200, formats: ['webp'] } },
        config: { animated: true, limits: { previewMemoryBytes } },
      });
      assert.deepEqual(await outcomes(world, ['own']), [expected]);
    }
  }
});

/** The first limit that lets `name` through is `needed`. */
async function assertNeeds(
  needed: number,
  name: string,
  opts: Parameters<typeof profileWorld>[0],
) {
  for (const [previewMemoryBytes, expected] of [
    [needed, ['created']],
    [needed - 1, refused],
  ] as const) {
    const world = await profileWorld({
      ...opts,
      config: { ...opts?.config, limits: { previewMemoryBytes } },
    });
    assert.deepEqual(await outcomes(world, [name]), [expected], `${needed}`);
  }
}

test('limits.previewMemoryBytes counts the copies that pipeline steps hold', async () => {
  const step = (raster: Raster) => raster;
  const inside = (width: number) =>
    ({ mode: 'inside', width, formats: ['jpeg'] }) as const;
  // Cropped from a 50×50 decode, so the preview is a raster of its own.
  const cropped = {
    mode: 'cover',
    width: 50,
    height: 25,
    formats: ['jpeg'],
  } as const;
  const cases: [Pipeline, ProfileCatalog[string], number][] = [
    [{ beforeSteps: [step] }, inside(50), 4 * 2 * 100 * 100],
    [{}, cropped, 4 * (50 * 50 + 50 * 25)],
    [{ steps: [step] }, cropped, 4 * (50 * 50 + 3 * 50 * 25)],
    [{ steps: [step] }, inside(100), 4 * (100 * 100 + 2 * 100 * 100)],
  ];
  for (const [pipeline, profile, needed] of cases) {
    await assertNeeds(needed, 'p', {
      body: await png(100, 100),
      profiles: { p: profile },
      pipelines: { default: pipeline },
    });
  }
});

test('limits.previewMemoryBytes judges a preview by the size the beforeSteps return', async () => {
  const crop = (raster: Raster) =>
    sharpToRaster(
      rasterToSharp(raster).extract({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
      }),
    );
  const profile = { mode: 'inside', width: 300, upscale: true } as const;
  const opts = {
    body: await png(400, 100),
    profiles: { p: { ...profile, formats: ['jpeg'] } } as const,
  };
  // The 100×100 crop becomes 300×300. Without the crop the preview would be 300×75.
  await assertNeeds(4 * (100 * 100 + 300 * 300), 'p', {
    ...opts,
    pipelines: { default: { beforeSteps: [crop] } },
  });
});

test('limits.previewMemoryBytes counts an SVG at the size it is drawn', async () => {
  const svg = (width: number, height: number) =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`,
    );
  // Never below its own size, and up to whole pixels when it is enlarged.
  await assertNeeds(4 * (400 * 400 + 20 * 20), 'p', {
    body: svg(400, 400),
    profiles: { p: { mode: 'inside', width: 20, formats: ['jpeg'] } },
  });
  await assertNeeds(4 * (102 * 68 + 100 * 67), 'p', {
    body: svg(30, 20),
    profiles: {
      p: { mode: 'inside', width: 100, upscale: true, formats: ['jpeg'] },
    },
  });
});

test('limits.previewMemoryBytes refuses an enlarged SVG and keeps the smaller preview', async () => {
  const world = await profileWorld({
    body: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>',
    ),
    profiles: {
      still: profiles.still,
      hero: { mode: 'inside', width: 400, upscale: true, formats: ['jpeg'] },
    },
    config: { limits: { previewMemoryBytes: 100_000 } },
  });
  assert.deepEqual(await outcomes(world, ['hero', 'still']), [
    refused,
    ['created'],
  ]);
});

test('a profile over limits.previewMemoryBytes does not take the lighter ones of its pipeline down', async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>',
  );
  const up = (width: number) =>
    ({ mode: 'inside', width, upscale: true, formats: ['jpeg'] }) as const;
  const step = (raster: Raster) => raster;
  const cases: [Buffer, ProfileCatalog, number, Pipeline][] = [
    [
      await png(400, 300),
      {
        light: { mode: 'cover', width: 36, height: 27, formats: ['jpeg'] },
        heavy: { mode: 'inside', width: 300, formats: ['jpeg'] },
      },
      100_000,
      {},
    ],
    [svg, { light: up(200), heavy: up(400) }, 200_000, {}],
    [svg, { light: up(200), heavy: up(400) }, 400_000, { beforeSteps: [step] }],
    [
      await png(100, 100),
      { light: up(50), heavy: up(1000) },
      100_000,
      { beforeSteps: [step] },
    ],
  ];
  for (const [body, catalog, previewMemoryBytes, pipeline] of cases) {
    const make = () =>
      profileWorld({
        body,
        profiles: catalog,
        pipelines: { default: pipeline },
        config: { limits: { previewMemoryBytes } },
      });
    assert.deepEqual(await outcomes(await make(), ['light', 'heavy']), [
      ['created'],
      refused,
    ]);
    assert.deepEqual(await outcomes(await make(), ['light']), [['created']]);
  }
});

test('a preview that does not fit beside the shared raster is decoded on its own', async () => {
  // The gallery is the shared 300×225 raster itself, so it needs no pixels of its own.
  const boxes: number[] = [];
  class BoxDecoder extends SharpDecoder {
    override render(bytes: Buffer, box: DecodeBox, opts: RenderOptions) {
      boxes.push(box.width);
      return super.render(bytes, box, opts);
    }
  }
  const world = await profileWorld({
    body: await png(400, 300),
    profiles: {
      card: { mode: 'cover', width: 36, height: 27, formats: ['jpeg'] },
      gallery: { mode: 'inside', width: 300, formats: ['jpeg'] },
    },
    decoders: [new BoxDecoder()],
    config: { limits: { previewMemoryBytes: 4 * 300 * 225 } },
  });
  boxes.length = 0;
  assert.deepEqual(await outcomes(world, ['card', 'gallery']), [
    ['created'],
    ['created'],
  ]);
  assert.deepEqual(boxes, [36, 300]);
});

test('a large still does not wait in memory beside the frames of an animation', async () => {
  const decoded = async (previewMemoryBytes?: number) => {
    const decoder = new CountingDecoder();
    const world = await profileWorld({
      body: gif,
      profiles: {
        moving: profiles.moving,
        large: { mode: 'inside', width: 300, upscale: true, formats: ['jpeg'] },
      },
      decoders: [decoder],
      config: { animated: true, limits: { previewMemoryBytes } },
    });
    decoder.frames.length = 0;
    assert.deepEqual(await outcomes(world, ['moving', 'large']), [
      ['created'],
      ['created'],
    ]);
    return decoder.frames;
  };
  assert.deepEqual(await decoded(), [FRAMES]);
  assert.deepEqual(await decoded(MOVING_BYTES), [FRAMES, 1]);
});

test('a failed decode takes only its own previews down, in any order of the request', async () => {
  // Six frames of noise, damaged after the first ones.
  const noise = Buffer.alloc(120 * 90 * 6 * 3);
  let state = 1;
  for (let i = 0; i < noise.length; i++) {
    state = (state * 48_271) % 2_147_483_647;
    noise[i] = state;
  }
  const body = await sharp(noise, {
    raw: { width: 120, height: 90 * 6, channels: 3, pageHeight: 90 },
  })
    .gif({ delay: Array(6).fill(100) })
    .toBuffer();
  const from = Math.floor(body.length * 0.6);
  body.fill(0xff, from, from + 3000);
  for (const names of [
    ['moving', 'still'],
    ['still', 'moving'],
  ]) {
    const world = await profileWorld({
      body,
      profiles: {
        moving: { mode: 'inside', width: 40, formats: ['webp'] },
        still: { mode: 'inside', width: 60, formats: ['jpeg'] },
      },
      config: {
        animated: true,
        limits: { previewMemoryBytes: 4 * 6 * (120 * 90 + 40 * 30) },
      },
    });
    const { results } = await world.images.ensure('m', names, {
      mode: 'inline',
    });
    const rows = Object.fromEntries(results.map((row) => [row.profile, row]));
    assert.equal(rows.still.status, 'created', names.join());
    assert.equal(rows.moving.status, 'failed', names.join());
    // Not always RESIZE_SOURCE_DAMAGED: the still's decode at the same moment can empty the error
    // text the engine keeps for the whole process (see helpers/sharpError.ts).
    assert.match(
      rows.moving.status === 'failed' ? rows.moving.reason : '',
      /^RESIZE_SOURCE_(DAMAGED|DECODE_FAILED)$/,
    );
  }
});

test('when every decode of a task fails, it is retried if one of them can succeed later', async () => {
  for (const [damaged, stopped] of [
    [1, false],
    [FRAMES, false],
    [1, true], // the worker stops during the last decode, the one of the still
  ] as const) {
    const stop = new AbortController();
    class Failing extends SharpDecoder {
      override async render(
        _bytes: Buffer,
        _box: DecodeBox,
        { frames }: RenderOptions,
      ): Promise<Raster> {
        if (stopped && frames === 1) {
          stop.abort();
        }
        throw frames === damaged
          ? new ResizeMediaError('damaged', {
              code: 'RESIZE_SOURCE_DAMAGED',
              retryable: false,
            })
          : new ResizeMediaError('busy', {
              code: 'RESIZE_SOURCE_DECODE_FAILED',
            });
      }
    }
    const queue = new MemoryTaskQueue();
    const world = await profileWorld({
      body: gif,
      profiles,
      queue,
      decoders: [new Failing()],
      config: {
        upload: { verify: 'none' },
        animated: true,
        limits: { previewMemoryBytes: MOVING_BYTES },
      },
    });
    const names = ['moving', 'still'];
    await world.images.ensure('m', names, { mode: 'queue' });
    const task = await queue.claim('default', 60_000);
    assert.ok(task);
    await assert.rejects(
      processorOf(world.images).processTask(task, { signal: stop.signal }),
      { retryable: true },
    );
    // Each preview names its own failure.
    const failures = [
      ['failed', 'RESIZE_SOURCE_DAMAGED', false],
      ['failed', 'RESIZE_SOURCE_DECODE_FAILED', true],
    ];
    assert.deepEqual(
      await outcomes(world, names),
      damaged === 1 ? failures.reverse() : failures,
    );
  }
});

test('a still beside an animation of its size is decoded the same with and without it', async () => {
  const boxes: [number, number][] = [];
  /** A vector that has frames, which no built-in decoder reports. */
  class MovingPdf extends TestPdfDecoder {
    override async inspect(bytes: Buffer) {
      return { ...(await super.inspect(bytes)), pages: 2, animated: true };
    }
    override async render(bytes: Buffer, box: DecodeBox, opts: RenderOptions) {
      const { data, info } = await super.render(bytes, box);
      if (opts.frames === 1) {
        boxes.push([box.width, box.height]);
        return { data, info };
      }
      return {
        data: Buffer.concat([data, data]),
        info: { ...info, frames: 2, delay: [100, 100] },
      };
    }
  }
  for (const names of [['b'], ['a', 'b']]) {
    const world = await profileWorld({
      body: fakePdf(39, 7, [200, 30, 30]),
      profiles: {
        a: { mode: 'cover', width: 133, height: 103, formats: ['jpeg'] },
        b: {
          mode: 'inside',
          width: 17,
          upscale: true,
          formats: ['webp', 'jpeg'],
        },
      },
      decoders: [new MovingPdf()],
      config: {
        animated: true,
        upload: { formats: ['pdf'] },
        limits: { previewMemoryBytes: 1344 },
      },
    });
    boxes.length = 0;
    await world.images.ensure('m', names, { mode: 'inline' });
    assert.deepEqual(boxes, [[39, 7]], names.join());
  }
});

test('a custom decoder may have a rasterSize of its own', async () => {
  class HostDecoder extends SharpDecoder {
    async rasterSize(): Promise<string> {
      return 'not the size of a decode';
    }
  }
  for (const previewMemoryBytes of [undefined, 1_000_000]) {
    const world = await profileWorld({
      body: await png(100, 100),
      profiles: { still: profiles.still },
      decoders: [new HostDecoder()],
      config: { limits: { previewMemoryBytes } },
    });
    assert.deepEqual(await outcomes(world, ['still']), [['created']]);
  }
});

test('previews that need more than limits.previewMemoryBytes together render in turn', async () => {
  class PeakEngine extends SharpEngine {
    active = 0;
    peak = 0;
    override async resize(
      raster: Raster,
      request: ResizeRequest,
      opts: EngineCallOptions,
    ) {
      this.active += 1;
      this.peak = Math.max(this.peak, this.active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const sized = await super.resize(raster, request, opts);
      this.active -= 1;
      return sized;
    }
  }
  const peak = async (previewMemoryBytes?: number) => {
    const engine = new PeakEngine();
    const world = await profileWorld({
      body: await png(100, 100),
      profiles: {
        a: { mode: 'inside', width: 90, formats: ['jpeg'] },
        b: { mode: 'inside', width: 80, formats: ['jpeg'] },
        c: { mode: 'inside', width: 70, formats: ['jpeg'] },
      },
      engine,
      config: { limits: { previewMemoryBytes } },
    });
    assert.deepEqual(await outcomes(world, ['a', 'b', 'c']), [
      ['created'],
      ['created'],
      ['created'],
    ]);
    return engine.peak;
  };
  assert.equal(await peak(), 2);
  // The shared 90×90 raster and any one preview fit, no two previews do.
  assert.equal(await peak(4 * 2 * 90 * 90), 1);
});

test('a refused preview leaves a stored sibling of an unmeasured original ready', async () => {
  const world = await profileWorld({
    body: gif,
    profiles,
    config: {
      animated: true,
      limits: { previewMemoryBytes: MOVING_BYTES - 1 },
    },
  });
  await world.images.ensure('m', ['still'], { mode: 'inline' });
  // As an original from old or imported data.
  const { original } = world.doc;
  assert.ok(original);
  delete original.width;
  delete original.height;
  assert.deepEqual(await outcomes(world, ['still', 'moving']), [
    ['alreadyReady'],
    refused,
  ]);
  assert.deepEqual(
    [world.doc.original?.width, world.doc.original?.height],
    [100, 100],
  );
});

test('a queued task for a refused preview is dead at once and names the limit', async () => {
  for (const names of [['moving'], ['both']]) {
    const queue = new MemoryTaskQueue();
    const world = await profileWorld({
      body: gif,
      profiles,
      queue,
      config: {
        animated: true,
        limits: { previewMemoryBytes: MOVING_BYTES - 1 },
      },
    });
    await world.images.ensure('m', names, { mode: 'queue' });
    const task = await queue.claim('default', 60000);
    assert.ok(task);
    await assert.rejects(
      processorOf(world.images).processTask(task),
      (error: ResizeError) => {
        assert.equal(error.retryable, false);
        const { cause } = error as { cause?: ResizeError };
        assert.equal(cause?.code, 'RESIZE_SOURCE_TOO_LARGE');
        assert.match(cause.message, /limits\.previewMemoryBytes \(399999\)/);
        return true;
      },
    );
  }
});

test('changing limits.previewMemoryBytes keeps the stored previews', async () => {
  const world = await profileWorld({
    body: gif,
    profiles,
    config: { animated: true },
  });
  await world.images.ensure('m', ['moving'], { mode: 'inline' });
  const images = await world.build({
    config: { animated: true, limits: { previewMemoryBytes: 1 } },
  });
  assert.deepEqual(await outcomes({ ...world, images }, ['moving']), [
    ['alreadyReady'],
  ]);
});

test('limits.previewMemoryBytes is optional and a positive integer', () => {
  const check = (previewMemoryBytes: unknown) => () =>
    validateResizeConfig(
      makeImageConfig({ limits: { previewMemoryBytes } } as never),
    );
  assert.doesNotThrow(check(undefined));
  assert.doesNotThrow(check(1));
  for (const value of [0, -1, 1.5, Number.POSITIVE_INFINITY, '1', null]) {
    assert.throws(check(value), /limits\.previewMemoryBytes/, String(value));
  }
});
