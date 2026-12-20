import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as api from './index.ts';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

// Every VALUE export the main entry is contractually required to expose.
// Kept as an explicit list so an ACCIDENTAL new value export
// (or a dropped one) fails THIS test rather than silently growing the public surface. Type-only
// re-exports (contract interfaces, TResizeTask, types.d.ts) are erased and never appear here.
const EXPECTED_VALUE_EXPORTS = [
  'Resizer',
  'ResizeConfigError',
  'ResizeError',
  'ResizeGenerateError',
  'ResizeMediaError',
  'ResizeNoOriginalError',
  'ResizeOriginalError',
  'ResizeSecurityError',
  'ResizeSetupError',
  'ResizeStorageError',
  'formatPictureUrls',
  'getResizer',
  'hasOriginal',
  'LockStore',
  'MediaStore',
  'ResizeStorage',
  'rasterToSharp',
  'ImageEngine',
  'SharpEngine',
  'SourceDecoder',
  'resetResizerForTests',
  'runWorker',
  'sharpToRaster',
  'TaskQueue',
  'RoutingTaskQueue',
  'carrierOf',
  'createResizer',
  'LogMetrics',
  'NoopMetrics',
  'ResizeMetrics',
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
  // Push delivery lives at …/lambda.js.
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
    for (const name of [
      'Resizer',
      'ResizeStorage',
      'MediaStore',
      'LockStore',
      'TaskQueue',
      'SourceDecoder',
      'ImageEngine',
      'SharpEngine',
    ]) {
      const v = asRecord[name];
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
      'resetResizerForTests',
      'runWorker',
      'hasOriginal',
      'formatPictureUrls',
      'rasterToSharp',
      'sharpToRaster',
    ]) {
      assert.equal(
        typeof asRecord[name],
        'function',
        `${name} should be a function`,
      );
    }
  });

  test('raw sizes, legacy operations and unguarded media writes are absent', () => {
    assert.equal(api.hasOriginal({ original: { storageRef: 'a' } }), true);
    for (const name of ['getSizeKey', 'parseSizeKey', 'isCatalogCovered']) {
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

// ---------------------------------------------------------------------------
// Import-time isolation. The `import * as api` + Object.keys above already proved the main
// entry loads with NO app installed and does not throw or construct a Resizer. Here we prove
// the resolved module graph never REACHES the optional-peer AWS drivers — a source-level walk
// of index.ts's relative import/export graph (test-local, ~25 lines).
// ---------------------------------------------------------------------------

// Collect every source file reachable from `entry` via static relative `from '…'` specifiers
// (import AND export re-exports; type-only ones included — harmless). Specifiers already carry
// the .ts extension in this codebase, so resolution is a plain path.resolve (no ext guessing).
function reachableGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (!file || seen.has(file)) {
      continue;
    }
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/from\s*['"](\.[^'"]+)['"]/g)) {
      stack.push(resolve(dirname(file), m[1]));
    }
  }
  return seen;
}

describe('import-time isolation (no optional peer in the main-entry graph)', () => {
  const graph = reachableGraph(resolve(SRC_DIR, 'index.ts'));

  test('the graph reaches no driver module', () => {
    const drivers = [...graph]
      .map((f) => relative(SRC_DIR, f))
      .filter((rel) => rel.startsWith('drivers/'));
    assert.deepEqual(drivers, [], 'drivers are subpath-only');
  });

  test('no file in the graph imports @aws-sdk/* or sqs-consumer', () => {
    for (const file of graph) {
      const src = readFileSync(file, 'utf8');
      const m = /from\s*['"](@aws-sdk\/[^'"]+|sqs-consumer|mongoose)['"]/.exec(
        src,
      );
      assert.equal(
        m,
        null,
        `${relative(SRC_DIR, file)} statically imports ${m?.[1]} — must stay driver-subpath-only`,
      );
    }
  });
});
