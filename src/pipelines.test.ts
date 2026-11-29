import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pipeline } from './contracts/pipeline.ts';
import { ResizeConfigError } from './errors.ts';
import { PipelineRegistry } from './pipelines.ts';

test('a seeded pipeline is returned by get()', () => {
  const photo: Pipeline = { beforeSteps: [] };
  const pipelines = new PipelineRegistry({ photo });
  assert.equal(pipelines.get('photo'), photo);
});

test('an unknown name returns one frozen empty pipeline', () => {
  const pipelines = new PipelineRegistry();
  const empty = pipelines.get('a');
  assert.deepEqual(empty, {});
  assert.equal(Object.isFrozen(empty), true);
  assert.equal(pipelines.get('a'), pipelines.get('b'));
});

test("has() is true for 'default' and seeded names only", () => {
  const pipelines = new PipelineRegistry({ photo: { variantSteps: [] } });
  assert.equal(pipelines.has('default'), true);
  assert.equal(pipelines.has('photo'), true);
  assert.equal(pipelines.has('video'), false);
  assert.equal(new PipelineRegistry().has('default'), true);
});

// A non-boolean serveStale would fail open (`!== false` serves stale rows), so it is refused.
for (const bad of ['false', 0, null] as const) {
  test(`serveStale: ${JSON.stringify(bad)} throws RESIZE_CONFIG_INVALID naming the pipeline`, () => {
    assert.throws(
      () =>
        new PipelineRegistry({
          blurred: { serveStale: bad as unknown as boolean },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeConfigError);
        assert.equal(err.code, 'RESIZE_CONFIG_INVALID');
        assert.match(err.message, /'blurred'/);
        assert.match(err.message, /`serveStale` must be a boolean/);
        return true;
      },
    );
  });
}

test('serveStale true, false or absent constructs', () => {
  const pipelines = new PipelineRegistry({
    shown: { serveStale: true },
    hidden: { serveStale: false },
    plain: {},
    unset: { serveStale: undefined },
  });
  assert.equal(pipelines.get('hidden').serveStale, false);
  assert.equal(pipelines.has('plain'), true);
});
