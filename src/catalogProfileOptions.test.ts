import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from './catalog.ts';
import { SharpEngine } from './engines/sharp.ts';
import { PipelineRegistry } from './pipelines.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';

const compile = (profile: object) =>
  new Catalog(
    { card: profile } as never,
    makeImageConfig(),
    new PipelineRegistry(),
    new SharpEngine(),
  );

test('unknown profile fields fail during catalog setup', () => {
  for (const field of ['format', 'pipline', 'unexpected']) {
    assert.throws(
      () => compile({ mode: 'cover', width: 10, height: 10, [field]: 'webp' }),
      {
        code: 'RESIZE_CONFIG_INVALID',
        message: `resize profile 'card': unknown field '${field}'`,
      },
    );
  }
});

test('legacy geometry retains its specific migration message', () => {
  assert.throws(() => compile({ geometry: { mode: 'inside', width: 10 } }), {
    code: 'RESIZE_CONFIG_INVALID',
    message:
      "resize profile 'card': put mode, width, height and upscale directly on the profile",
  });
});

test('all supported profile fields remain accepted', () => {
  assert.doesNotThrow(() =>
    compile({
      mode: 'cover',
      width: 10,
      height: 10,
      upscale: false,
      formats: ['webp'],
      pipeline: 'default',
      stale: 'never',
    }),
  );
});
