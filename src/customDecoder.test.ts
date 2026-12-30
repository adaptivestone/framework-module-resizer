// Host decoders participate in the same named profile recipes, inline and queued.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { DecodeBox, RenderOptions } from './contracts/decoder.ts';
import { createDecoderSet } from './decoderSet.ts';
import { SharpDecoder } from './decoders/sharp.ts';
import { ResizeMediaError, type ResizeOriginalError } from './errors.ts';
import { processorOf } from './resizer.ts';
import { MemoryTaskQueue, refKey } from './testHelpers/fakes.ts';
import { fakePdf, TestPdfDecoder } from './testHelpers/pdfDecoder.ts';
import {
  createdRows,
  profileWorld,
  statuses,
} from './testHelpers/profileWorld.ts';

const red: [number, number, number] = [200, 30, 30];
const pdf = fakePdf(300, 200, red);
const profiles = {
  card: {
    mode: 'inside' as const,
    width: 150,
    height: 100,
    formats: ['jpeg', 'webp'],
  },
  square: {
    mode: 'cover' as const,
    width: 60,
    height: 60,
    formats: ['webp'],
  },
};
const config = { upload: { formats: ['pdf'] } };

test('a private PDF original renders every profile through the host decoder', async () => {
  const decoder = new TestPdfDecoder();
  const world = await profileWorld({
    body: pdf,
    profiles,
    decoders: [decoder],
    config,
  });
  assert.equal(world.doc.original?.format, 'pdf');
  assert.equal(world.doc.original?.contentType, 'application/pdf');
  assert.deepEqual(
    [world.doc.original?.width, world.doc.original?.height],
    [300, 200],
  );
  assert.deepEqual(
    world.files.get(refKey(world.doc.original?.storageRef)),
    pdf,
  );
  const rows = createdRows(
    (await world.images.ensure('m', ['card', 'square'], { mode: 'inline' }))
      .results,
  );
  assert.equal(rows.length, 3);
  assert.equal(decoder.renders.length, 1);
  for (const row of rows) {
    const bytes = world.files.get(refKey(row.storageRef));
    assert.ok(bytes);
    const { data, info } = await sharp(bytes)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.deepEqual(
      [info.width, info.height],
      [row.actualWidth, row.actualHeight],
    );
    assert.ok(red.every((value, i) => Math.abs(value - data[i]) < 10));
  }
});

test('queued delivery uses the same host decoder and authoritative profile geometry', async () => {
  const decoder = new TestPdfDecoder();
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({
    body: pdf,
    profiles,
    decoders: [decoder],
    config,
    queue,
  });
  assert.deepEqual(
    statuses(
      (await world.images.ensure('m', ['square'], { mode: 'queue' })).results,
    ),
    ['accepted'],
  );
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  await processorOf(world.images).processTask(task);
  assert.equal(world.images.read(world.doc, ['square'])[0].status, 'ready');
  assert.equal(world.doc.previews?.[0].actualWidth, 60);
  assert.equal(decoder.renders.length, 1);
});

test('a custom source cannot upload outside the configured original format allowlist', async () => {
  const world = await profileWorld({
    profiles,
    decoders: [new TestPdfDecoder()],
  });
  await assert.rejects(
    world.images.uploadOriginal({ body: pdf, visibility: 'private' }),
    { code: 'RESIZE_ORIGINAL_FORMAT_DISABLED' },
  );
  assert.equal(world.files.size, 0);
});

test('a decoder must opt in before its custom original may be public', async () => {
  const world = await profileWorld({
    profiles,
    decoders: [new TestPdfDecoder()],
    config,
  });
  await assert.rejects(
    world.images.uploadOriginal({ body: pdf, visibility: 'public' }),
    (err: ResizeOriginalError) =>
      err.code === 'RESIZE_ORIGINAL_PUBLIC_REFUSED' && !err.retryable,
  );
  class PublicPdf extends TestPdfDecoder {
    readonly publicOriginals = true;
  }
  const open = await profileWorld({
    profiles,
    decoders: [new PublicPdf()],
    config,
  });
  assert.equal(
    (await open.images.uploadOriginal({ body: pdf, visibility: 'public' }))
      .format,
    'pdf',
  );
});

test('a worker without the source decoder reports a retryable missing decoder result', async () => {
  const world = await profileWorld({
    body: pdf,
    profiles,
    decoders: [new TestPdfDecoder()],
    config,
  });
  const other = await profileWorld({ profiles });
  other.doc.original = world.doc.original;
  other.storage.download = async () => pdf;
  const [result] = (
    await other.images.ensure('m', ['square'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(
    result.status === 'failed' && result.reason,
    'RESIZE_DECODER_MISSING',
  );
  assert.equal(result.status === 'failed' && result.retryable, true);
});

test('host decoders take precedence over the built-in decoder for supported formats', async () => {
  const sharpDecoder = new SharpDecoder();
  let renders = 0;
  const png = await sharp({
    create: { width: 30, height: 20, channels: 3, background: 'red' },
  })
    .png()
    .toBuffer();
  const world = await profileWorld({
    body: png,
    config: { upload: { verify: 'none' } },
    decoders: [
      {
        formats: ['png'],
        publicOriginals: true,
        inspect: (...args) => sharpDecoder.inspect(...args),
        render: async (...args) => {
          renders++;
          return sharpDecoder.render(...args);
        },
      },
    ],
  });
  await world.images.ensure('m', ['preview'], { mode: 'inline' });
  assert.equal(renders, 1);
});

test('an invalid decoder raster is diagnosed before its bytes reach the engine', async () => {
  const decoder = new TestPdfDecoder();
  decoder.render = async () => ({
    data: Buffer.alloc(0),
    info: { width: 10, height: 10, channels: 3 },
  });
  const world = await profileWorld({
    body: pdf,
    profiles,
    decoders: [decoder],
    config,
  });
  const [result] = (
    await world.images.ensure('m', ['square'], {
      mode: 'inline',
    })
  ).results;
  assert.equal(
    result.status === 'failed' && result.reason,
    'RESIZE_DECODER_INVALID',
  );
  assert.equal(world.files.size, 1);
});

test('decoder lists reject malformed entries and retain an explicit refusal', async () => {
  for (const input of [
    null,
    {},
    [null],
    [{ formats: [], inspect() {}, render() {} }],
  ]) {
    assert.throws(() => createDecoderSet(input), {
      code: 'RESIZE_DECODER_INVALID',
    });
  }
  const refused = new ResizeMediaError('private source', {
    code: 'RESIZE_SOURCE_FORMAT_UNSUPPORTED',
    retryable: false,
  });
  const decoder = {
    formats: ['pdf'],
    inspect: async () => {
      throw refused;
    },
    render: async () => {
      throw Error('unused');
    },
  };
  const set = createDecoderSet([decoder]);
  assert.equal(set.decoders[0], decoder);
});

test('an enlarged sibling over the pixel budget leaves the other profiles of a vector source ready', async () => {
  const decoder = new TestPdfDecoder();
  const { images } = await profileWorld({
    body: fakePdf(200, 2000, red),
    profiles: {
      thumb: { mode: 'inside', width: 10, formats: ['webp'] },
      hero: {
        mode: 'cover',
        width: 600,
        height: 600,
        upscale: true,
        formats: ['webp'],
      },
    },
    decoders: [decoder],
    // The hero needs 600×6000 pixels of the page.
    config: { ...config, limits: { sourcePixels: 1_000_000 } },
  });
  assert.ok((await images.ensure('m', 'thumb')).ready);
  assert.ok((await images.ensure('m', 'hero')).ready);
  const [small, large] = decoder.renders;
  assert.deepEqual([small?.width, small?.height], [10, 100]);
  // As sharp as the budget allows, in the page's proportions.
  assert.ok(large && large.width >= 310);
  assert.ok(large.width * large.height <= 1_000_000);
  assert.ok(Math.abs(large.height / large.width - 10) < 0.05);
});

/** A vector source with 64 frames. `boxes` holds each box and frame count it was asked for. */
class AnimatedDecoder extends TestPdfDecoder {
  readonly boxes: number[][] = [];
  override async inspect(bytes: Buffer) {
    const info = await super.inspect(bytes);
    return { ...info, pages: 64, animated: true };
  }
  override async render(bytes: Buffer, box: DecodeBox, opts?: RenderOptions) {
    const frames = opts?.frames ?? 1;
    this.boxes.push([box.width, box.height, frames]);
    const { data, info } = await super.render(bytes, box);
    return {
      data: Buffer.concat(Array.from({ length: frames }, () => data)),
      info: { ...info, frames },
    };
  }
}

async function animatedBoxes(
  profiles: Record<string, { width: number; format: string }>,
  requests: string[][],
): Promise<number[][]> {
  const decoder = new AnimatedDecoder();
  const { images } = await profileWorld({
    body: fakePdf(200, 200, red),
    profiles: Object.fromEntries(
      Object.entries(profiles).map(([name, { width, format }]) => [
        name,
        { mode: 'inside', width, upscale: true, formats: [format] },
      ]),
    ),
    decoders: [decoder],
    config: { ...config, animated: true },
  });
  for (const names of requests) {
    assert.ok((await images.ensure('m', names)).ready, String(names));
  }
  return decoder.boxes;
}

test('an enlarged sibling leaves an animated vector source within the pixel budget', async () => {
  const profiles = {
    card: { width: 400, format: 'webp' },
    hero: { width: 1400, format: 'jpeg' },
  };
  const [card, hero] = await animatedBoxes(profiles, [['card'], ['hero']]);
  assert.equal(card?.[2], 64);
  // The box does not depend on what is requested.
  assert.deepEqual(hero?.slice(0, 2), card?.slice(0, 2));
});

test('an enlarged animated vector source is as large as its own frames allow', async () => {
  const [still] = await animatedBoxes(
    { hero: { width: 2000, format: 'jpeg' } },
    [['hero']],
  );
  assert.deepEqual(still, [2000, 2000, 1]);
  const [moving] = await animatedBoxes(
    { hero: { width: 2000, format: 'webp' } },
    [['hero']],
  );
  assert.deepEqual(moving, [2000, 2000, 12]);
});

test('an enlarged render that fails leaves the smaller profiles of its batch ready', async () => {
  class Heavy extends TestPdfDecoder {
    override async render(...args: Parameters<TestPdfDecoder['render']>) {
      if (args[1].width > 100) {
        throw new ResizeMediaError('too heavy', {
          code: 'RESIZE_SVG_RENDER_TIMEOUT',
          retryable: false,
        });
      }
      return super.render(...args);
    }
  }
  const { images, doc } = await profileWorld({
    body: fakePdf(100, 100, red),
    profiles: {
      hero: { mode: 'inside', width: 400, upscale: true, formats: ['webp'] },
      thumb: { mode: 'inside', width: 10, formats: ['webp'] },
      own: { mode: 'inside', width: 100, formats: ['webp'] },
    },
    decoders: [new Heavy()],
    config,
  });
  const report = await images.ensure('m', ['hero', 'thumb', 'own']);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.issues.map(({ profile, reason }) => [profile, reason]),
    [['hero', 'RESIZE_SVG_RENDER_TIMEOUT']],
  );
  assert.deepEqual(doc.previews?.map((p) => p.sizeKey).sort(), [
    '@own',
    '@thumb',
  ]);
});
