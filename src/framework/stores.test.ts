import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import mongoose from 'mongoose';
import { resizeMediaSchemaFragment } from '../drivers/mongo/mediaFragment.ts';
import { ResizeConfigError, ResizeSetupError } from '../errors.ts';
import { writeExpectation } from '../helpers/mediaRevision.ts';
import { makeResizeConfig } from '../testHelpers/resizeConfig.ts';
import type { MediaLike, Preview } from '../types.d.ts';
import { FrameworkLockStore } from './locks.ts';
import { FrameworkMediaStore } from './media.ts';

const mediaStore = new FrameworkMediaStore();
const scope = { resizer: 'default', pipeline: 'default' };
const original = {
  sourceRevision: 'v1',
  storageRef: { key: 'o' },
  width: 64,
  height: 48,
};
function installApp(model: unknown, name = 'File') {
  resetAppInstance();
  setAppInstance({
    getConfig: () => makeResizeConfig({ mediaModelName: name }),
    getModel: () => model,
    logger: { info() {}, warn() {}, error() {} },
  } as never);
}
afterEach(resetAppInstance);
const preview = (key: string): Preview => ({
  identity: 'default:default:@thumb:jpeg',
  resizer: 'default',
  pipeline: 'default',
  sourceRevision: 'v1',
  generation: '0:0',
  profileStamp: 'profile',
  origin: 'origin',
  encodeSig: 'recipe',
  storageRef: { key },
  sizeKey: '@thumb',
  format: 'jpeg',
  contentType: 'image/jpeg',
});

test('FrameworkMediaStore resolves the configured model at each load', async () => {
  const doc = { id: 'm', previews: [] };
  const asked: string[] = [];
  setAppInstance({
    getConfig: () => makeResizeConfig({ mediaModelName: 'Photo' }),
    getModel: (name: string) => {
      asked.push(name);
      return { findById: async () => doc };
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  assert.equal(await mediaStore.loadMedia('m'), doc);
  assert.deepEqual(asked, ['Photo']);
});

test('an unknown framework model is a configuration failure on reads and commands', async () => {
  installApp(undefined, 'Missing');
  await assert.rejects(mediaStore.loadMedia('m'), {
    code: 'RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN',
  });
  await assert.rejects(
    mediaStore.commit({
      mediaId: 'm',
      expected: writeExpectation({ original }, scope),
      rows: [],
    }),
    (error: unknown) =>
      error instanceof ResizeConfigError &&
      error.code === 'RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN',
  );
});

test('an explicit media model name takes precedence over configuration', async () => {
  const asked: string[] = [];
  setAppInstance({
    getConfig: () => makeResizeConfig({ mediaModelName: 'File' }),
    getModel: (name: string) => {
      asked.push(name);
      return { findById: async () => null };
    },
    logger: { info() {}, warn() {}, error() {} },
  } as never);
  await new FrameworkMediaStore({ modelName: 'Photo' }).loadMedia('m');
  assert.deepEqual(asked, ['Photo']);
});

test('FrameworkMediaStore delegates one revision-fenced commit pipeline to host middleware', async () => {
  const old = preview('old');
  const next = preview('next');
  const doc: MediaLike = { id: 'm', original, previews: [old] };
  const calls: Array<{
    filter: Record<string, unknown>;
    update: unknown;
    options: unknown;
  }> = [];
  installApp({
    findOneAndUpdate: async (
      filter: Record<string, unknown>,
      update: unknown,
      options: unknown,
    ) => {
      calls.push({ filter, update, options });
      return { previews: [old] };
    },
  });
  const result = await mediaStore.commit({
    mediaId: 'm',
    expected: writeExpectation(doc, scope),
    rows: [next],
    backfillDims: { width: 80, height: 60 },
  });
  assert.equal(result.status, 'committed');
  assert.deepEqual(result.stored, [next]);
  assert.deepEqual(result.removed, [old]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].filter['original.sourceRevision'], 'v1');
  assert.ok(Array.isArray(calls[0].filter.$and));
  assert.ok(Array.isArray(calls[0].update));
  assert.deepEqual(calls[0].options, {
    projection: { previews: 1 },
    returnDocument: 'before',
    updatePipeline: true,
    lean: true,
    strictQuery: false,
  });
});

test('FrameworkMediaStore invalidates an empty scope atomically', async () => {
  const calls: unknown[] = [];
  installApp({
    findOneAndUpdate: async (...args: unknown[]) => {
      calls.push(args);
      return { previews: [], resizeGenerations: {} };
    },
  });
  const result = await mediaStore.invalidatePreviews({
    mediaId: 'm',
    ...scope,
  });
  assert.equal(result.status, 'committed');
  assert.deepEqual(result.removed, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.values(result.generations), [1]);
});

test('FrameworkMediaStore verifies revision fields and numeric original dimensions', () => {
  installApp({ schema: new mongoose.Schema({ ...resizeMediaSchemaFragment }) });
  assert.doesNotThrow(() => mediaStore.verify());
  const { generation: _generation, ...outdated } =
    resizeMediaSchemaFragment.previews[0];
  installApp({
    schema: new mongoose.Schema({
      ...resizeMediaSchemaFragment,
      previews: [outdated],
    }),
  });
  assert.throws(
    () => mediaStore.verify(),
    (error: unknown) =>
      error instanceof ResizeSetupError &&
      error.code === 'RESIZE_MONGO_MEDIA_MODEL_OUTDATED' &&
      error.message.includes('previews.generation'),
  );
});

test("FrameworkLockStore.verify() fails when the framework's Lock model is not registered", () => {
  setAppInstance({
    getModel: (name: string) => (name === 'Lock' ? undefined : {}),
  } as never);
  assert.throws(
    () => new FrameworkLockStore().verify(),
    (err: Error & { code?: string }) =>
      err instanceof ResizeSetupError &&
      err.code === 'RESIZE_MONGO_MODEL_MISSING' &&
      /Lock model/.test(err.message),
  );
});

test('both stores can be built before the framework app exists', () => {
  // Nothing is read from the framework until first use.
  resetAppInstance();
  assert.doesNotThrow(() => new FrameworkMediaStore());
  assert.doesNotThrow(() => new FrameworkLockStore());
});
