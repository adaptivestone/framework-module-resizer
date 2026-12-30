import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as drivers from './drivers.ts';
import * as api from './index.ts';
import * as pipeline from './pipeline.ts';
import * as testing from './testing.ts';

// Every VALUE export the main entry is contractually required to expose.
// Kept as an explicit list so an ACCIDENTAL new value export
// (or a dropped one) fails THIS test rather than silently growing the public surface. Type-only
// re-exports (contract interfaces, TResizeTask, types.d.ts) are erased and never appear here.
const EXPECTED_VALUE_EXPORTS = [
  'Resizer',
  'ResizeError',
  'createResizer',
  'getResizer',
  'hasOriginal',
  'runWorker',
];

// Drivers are SUBPATH-ONLY (the uniform rule 02 · §6) — they must NEVER appear on the main entry.
const DRIVER_NAMES = [
  'MongoTaskQueue',
  'SqsTaskQueue',
  'S3Storage',
  'LocalFsStorage',
  'FrameworkMediaStore',
  'MongoMediaStore',
  'mongoParts',
  'createResizeModels',
  // The framework adapter lives at …/framework.js, never on the framework-free main entry.
  'ResizeTaskModel',
  'ResizeWorker',
  'runResizeWorker',
  'FrameworkResizer',
  // Removed experimental push handler.
  'createSqsHandler',
];

const asRecord = api as unknown as Record<string, unknown>;

describe('public API surface (src/index.ts)', () => {
  test('exposes EXACTLY the expected value exports — no accidental growth/shrink', () => {
    assert.deepEqual(
      Object.keys(api).sort(),
      [...EXPECTED_VALUE_EXPORTS].sort(),
    );
  });

  test('the classes are constructors (function with a prototype)', () => {
    for (const v of [
      api.Resizer,
      drivers.ResizeStorage,
      drivers.MediaStore,
      drivers.LockStore,
      drivers.TaskQueue,
      drivers.SourceDecoder,
      drivers.ImageEngine,
      drivers.SharpEngine,
    ]) {
      const name = v.name;
      assert.equal(typeof v, 'function', `${name} should be a class/function`);
      assert.ok(
        (v as { prototype?: unknown }).prototype,
        `${name} should have a prototype`,
      );
    }
  });

  test('the helpers + registry accessors are functions', () => {
    for (const name of [
      'createResizer',
      'getResizer',
      'runWorker',
      'hasOriginal',
    ]) {
      assert.equal(
        typeof asRecord[name],
        'function',
        `${name} should be a function`,
      );
    }
  });

  test('extension helpers and test reset live outside the application API', () => {
    assert.equal(typeof testing.resetResizerForTests, 'function');
    assert.equal(typeof pipeline.rasterToSharp, 'function');
    assert.equal(typeof pipeline.sharpToRaster, 'function');
  });

  test('raw sizes, legacy operations and unguarded media writes are absent', () => {
    assert.equal(api.hasOriginal({ original: { storageRef: 'a' } }), true);
    for (const name of [
      'getSizeKey',
      'parseSizeKey',
      'isCatalogCovered',
      'formatPictureUrls',
    ]) {
      assert.equal(name in api, false);
    }
    for (const name of ['resolve', 'generate', 'prewarm']) {
      assert.equal(name in api.Resizer.prototype, false);
    }
  });

  test('NO driver value exports leak onto the main entry (subpath-only rule)', () => {
    for (const name of DRIVER_NAMES) {
      assert.equal(
        name in api,
        false,
        `${name} must NOT be exported from the main entry`,
      );
    }
  });
});

// The media schema fragment is Mongoose schema syntax, so it lives with the Mongo driver; the
// framework adapter re-exports the same objects for framework hosts.
describe('moved exports', () => {
  test('…/drivers/mongo.js and …/framework.js export the one fragment; the main entry does not', async () => {
    const mongo = await import('./drivers/mongo/index.ts');
    const framework = await import('./framework/index.ts');
    assert.equal(typeof mongo.resizeMediaSchemaFragment, 'object');
    assert.strictEqual(
      framework.resizeMediaSchemaFragment,
      mongo.resizeMediaSchemaFragment,
    );
    assert.strictEqual(framework.resizeMediaPaths, mongo.resizeMediaPaths);
    assert.deepEqual(mongo.resizeMediaPaths, [
      'original',
      'previews',
      'resizeGenerations',
    ]);
    assert.equal('resizeMediaSchemaFragment' in api, false);
    assert.equal('resizeMediaPaths' in api, false);
  });
});
