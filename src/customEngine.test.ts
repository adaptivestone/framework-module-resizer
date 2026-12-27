// The same compiled profiles render through an engine and decoder with no image-library internals.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Raster } from './contracts/decoder.ts';
import type { EngineCallOptions, ResizeRequest } from './contracts/engine.ts';
import { processorOf } from './resizer.ts';
import { FakePngDecoder } from './testHelpers/fakeDecoder.ts';
import { decodePng, encodePng, FakeEngine } from './testHelpers/fakeEngine.ts';
import { MemoryTaskQueue, refKey } from './testHelpers/fakes.ts';
import {
  createdRows,
  profileWorld,
  statuses,
} from './testHelpers/profileWorld.ts';

const source = (rgba = [200, 30, 90, 128]) => {
  const data = Buffer.alloc(64 * 48 * 4);
  for (let i = 0; i < data.length; i += 4) {
    data.set(rgba, i);
  }
  return encodePng({ data, info: { width: 64, height: 48, channels: 4 } });
};
const profiles = {
  card: {
    mode: 'inside' as const,
    width: 32,
    formats: ['jpeg', 'webp'],
  },
  avatar: {
    mode: 'cover' as const,
    width: 16,
    height: 16,
    formats: ['webp'],
  },
};

test('a custom engine writes the actual geometry declared by each profile', async () => {
  const engine = new FakeEngine();
  const world = await profileWorld({
    body: source(),
    profiles,
    engine,
    decoders: [new FakePngDecoder()],
  });
  const rows = createdRows(
    (await world.images.ensure('m', ['card', 'avatar'], { mode: 'inline' }))
      .results,
  );
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const bytes = world.files.get(refKey(row.storageRef));
    assert.ok(bytes);
    const { info } = decodePng(bytes);
    assert.deepEqual(
      [info.width, info.height],
      row.sizeKey === '@card' ? [32, 24] : [16, 16],
    );
    assert.deepEqual(
      [info.width, info.height],
      [row.actualWidth, row.actualHeight],
    );
  }
  assert.equal(engine.calls.filter((call) => call.op === 'resize').length, 2);
  assert.equal(engine.calls.filter((call) => call.op === 'encode').length, 3);
});

test('flatten is requested only for configured opaque output formats', async () => {
  const engine = new FakeEngine();
  const world = await profileWorld({
    body: source(),
    profiles,
    engine,
    decoders: [new FakePngDecoder()],
  });
  await world.images.ensure('m', ['card'], { mode: 'inline' });
  assert.equal(
    engine.calls.find((call) => call.op === 'encode' && call.format === 'jpeg')
      ?.background,
    '#ffffff',
  );
  assert.equal(
    engine.calls.find((call) => call.op === 'encode' && call.format === 'webp')
      ?.background,
    undefined,
  );
});

test('a custom premultiplied resize result reaches the encoder as straight alpha', async () => {
  class Premultiplying extends FakeEngine {
    override async resize(
      raster: Raster,
      request: ResizeRequest,
      options: EngineCallOptions,
    ) {
      const out = await super.resize(raster, request, options);
      for (let i = 0; i < out.data.length; i += 4) {
        for (let c = 0; c < 3; c++) {
          out.data[i + c] = Math.round(
            (out.data[i + c] * out.data[i + 3]) / 255,
          );
        }
      }
      return { data: out.data, info: { ...out.info, premultiplied: true } };
    }
  }
  const world = await profileWorld({
    body: source([200, 100, 50, 51]),
    profiles,
    engine: new Premultiplying(),
    decoders: [new FakePngDecoder()],
  });
  const rows = createdRows(
    (await world.images.ensure('m', ['avatar'], { mode: 'inline' })).results,
  );
  const bytes = world.files.get(refKey(rows[0].storageRef));
  assert.ok(bytes);
  assert.deepEqual(
    [...decodePng(bytes).data.subarray(0, 4)],
    [200, 100, 50, 51],
  );
});

test('queued delivery uses the injected engine rather than Sharp resize or encode', async () => {
  const engine = new FakeEngine();
  const queue = new MemoryTaskQueue();
  const world = await profileWorld({
    body: source(),
    profiles,
    engine,
    decoders: [new FakePngDecoder()],
    queue,
  });
  assert.deepEqual(
    statuses(
      (await world.images.ensure('m', ['avatar'], { mode: 'queue' })).results,
    ),
    ['accepted'],
  );
  const task = await queue.claim('default', 60000);
  assert.ok(task);
  await processorOf(world.images).processTask(task);
  assert.equal(engine.calls.filter((call) => call.op === 'encode').length, 1);
  assert.equal(world.images.read(world.doc, ['avatar'])[0].status, 'ready');
});

const run = promisify(execFile);
const BLOCK_SHARP = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module';
const report = (parentURL) => {
  const message = 'sharp was imported from ' + parentURL;
  console.error(message);
  process.exitCode = 1;
  throw new Error(message);
};
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'sharp' || specifier.startsWith('sharp/')) {
    report(context.parentURL);
  }
  const resolved = next(specifier, context);
  if (resolved.url.includes('/node_modules/sharp/') || resolved.url.includes('/node_modules/@img/sharp')) {
    report(context.parentURL);
  }
  return resolved;
} });`)}`;

/** A child that never exits fails its test here, instead of holding the file until CI's job limit. */
const runBlocked = (args: string[]) =>
  run(process.execPath, ['--no-warnings', '--import', BLOCK_SHARP, ...args], {
    timeout: 60_000,
  });

test('the hook that blocks Sharp does block it', async () => {
  for (const code of [
    "await import('sharp')",
    "await import('sharp').catch(() => {})",
    "import { createRequire } from 'node:module'; try { createRequire(import.meta.url)('sharp'); } catch {}",
    `await import(${JSON.stringify(import.meta.resolve('sharp'))}).catch(() => {})`,
  ]) {
    await assert.rejects(
      runBlocked(['--input-type=module', '-e', code]),
      (err: Error & { stderr: string }) =>
        /sharp was imported from/.test(err.stderr),
      code,
    );
  }
});

test('the Processor renders through a fake engine where importing Sharp throws', async () => {
  const file = fileURLToPath(
    new URL('./testHelpers/noSharpRun.ts', import.meta.url),
  );
  const { stdout } = await runBlocked(['--experimental-strip-types', file]);
  assert.match(stdout, /rendered without sharp/);
});
