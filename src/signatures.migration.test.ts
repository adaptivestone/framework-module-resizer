// Deliberately retain the pre-0.6 recipe: migration must reject its rows even when source and
// application pipeline version did not change.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from './catalog.ts';
import { SharpEngine } from './engines/sharp.ts';
import { isFreshRow } from './freshness.ts';
import { PipelineRegistry } from './pipelines.ts';
import {
  canonicalJson,
  encodeSignature,
  previewOrigin,
  shortHash,
} from './signatures.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type { Preview, ResizeConfig } from './types.d.ts';

function previousRecipe(
  config: ResizeConfig,
  row: { format: string; fit: boolean; version?: string },
  geometryPolicy = false,
): string {
  const { format, fit, version } = row;
  const { sharpen } = config.encode;
  return shortHash(
    canonicalJson({
      format,
      ...(geometryPolicy ? { geometryPolicy: 'step-independent-v1' } : {}),
      encode: config.encode.formats[format] ?? {},
      sharpen: sharpen !== false && (fit ? sharpen.inside : sharpen.cover),
      flatten: config.encode.flatten.formats.includes(format)
        ? config.encode.flatten.background
        : null,
      maxSize: fit ? { width: 2000, height: 1200 } : null,
      resultDimension: config.limits.resultDimension,
      animated: ['gif', 'webp'].includes(format)
        ? {
            animated: config.animated,
            animationFrames: config.limits.animationFrames,
            pixelBudget: Math.min(
              config.limits.sourcePixels,
              config.limits.inputPixels,
            ),
          }
        : null,
      version: version ?? null,
    }),
  );
}

const origin = previewOrigin({ key: 'original' }, { width: 100, height: 80 });
const stored = (format: string, encodeSig: string): Preview => ({
  storageRef: { key: 'preview' },
  sizeKey: '300x300',
  format,
  contentType: `image/${format}`,
  origin,
  encodeSig,
});

test('old step-dependent raw geometry rows are stale without changing the pipeline version', () => {
  const config = makeImageConfig();
  const old = previousRecipe(config, { format: 'jpeg', fit: false });
  assert.equal(old, '83d53beb7e1f8872');
  assert.equal(
    isFreshRow(stored('jpeg', old), {
      origin,
      encodeSig: encodeSignature(config, { format: 'jpeg', mode: 'cover' }),
    }),
    false,
  );
});

test('old shared-frame animation rows are stale even with the new geometry policy', () => {
  const config = makeImageConfig({ animated: true });
  const old = previousRecipe(config, { format: 'webp', fit: false }, true);
  assert.equal(
    isFreshRow(stored('webp', old), {
      origin,
      encodeSig: encodeSignature(config, { format: 'webp', mode: 'cover' }),
    }),
    false,
  );
});

test('profile stamps and recipes include the new geometry policy', () => {
  const config = makeImageConfig();
  const engine = new SharpEngine();
  const pipelines = new PipelineRegistry({
    default: { steps: [(r) => r], version: 'v1' },
  });
  const geometry = {
    mode: 'cover' as const,
    width: 300,
    height: 300,
    upscale: false,
  };
  const profiles = new Catalog(
    { avatar: { ...geometry, formats: ['jpeg'] } },
    config,
    pipelines,
    engine,
  );
  const current = profiles.select(['avatar'])[0].variants[0];
  const { quality: _quality, ...codec } = config.encode.formats.jpeg;
  const withoutQuality = {
    ...config,
    encode: { ...config.encode, formats: { jpeg: codec } },
  };
  const oldStamp = shortHash(
    canonicalJson({
      geometry,
      pipeline: 'default',
      version: 'v1',
      engine: engine.id,
      animated: false,
      before: 0,
      after: 1,
      settings: previousRecipe(withoutQuality, { format: 'jpeg', fit: false }),
    }),
  );
  const oldRecipe = previousRecipe(config, {
    format: 'jpeg',
    fit: false,
    version: oldStamp,
  });
  assert.notEqual(current.profileStamp, oldStamp);
  assert.notEqual(current.recipe, oldRecipe);
  assert.equal(
    isFreshRow(stored('jpeg', oldRecipe), {
      origin,
      encodeSig: current.recipe,
    }),
    false,
  );
  assert.equal(
    isFreshRow(stored('jpeg', current.recipe), {
      origin,
      encodeSig: current.recipe,
    }),
    true,
  );
});
