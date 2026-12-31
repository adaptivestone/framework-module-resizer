import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from './catalog.ts';
import { expectedOrigin } from './freshness.ts';
import { PipelineRegistry } from './pipelines.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type { MissingPreview, Preview } from './types.d.ts';

const scope = { resizer: 'default', pipeline: 'default' };
const catalog = new Catalog(
  {
    card: {
      mode: 'cover',
      width: 360,
      height: 270,
      formats: ['webp'],
    },
  },
  makeImageConfig(),
  new PipelineRegistry(),
);
const [variant] = catalog.select(['card'])[0].variants;
const original = {
  storageRef: 'asset',
  sourceRevision: 's1',
  width: 600,
  height: 800,
};
const request = {
  profile: 'card',
  sizeKey: '@card',
  format: 'webp',
  recipe: variant.recipe,
  sourceRevision: 's1',
  generation: '0:0',
};
const row: Preview = {
  ...scope,
  ...request,
  storageRef: 'file',
  contentType: 'image/webp',
  encodeSig: variant.recipe,
  profileStamp: variant.profileStamp,
  origin: expectedOrigin(original),
};
const id = catalog.identity(scope, variant);

test('workers accept only configured profiles and use local geometry', () => {
  for (const payload of [
    { sizeKey: '360x270', format: 'webp' },
    { ...request, profile: 'other' },
    { ...request, recipe: 'v2' },
    { ...request, format: 'jpeg' },
    { ...request, generation: undefined },
    { ...request, sourceRevision: undefined },
  ]) {
    assert.throws(
      () =>
        catalog.taskVariants({ original }, scope, [payload as MissingPreview]),
      {
        code: 'RESIZE_SIZE_INVALID',
        retryable: false,
      },
    );
  }
  const overridden = { ...request, requestedWidth: 999999 };
  assert.deepEqual(
    catalog.taskVariants({ original }, scope, [request, overridden]).requested,
    [variant],
  );
  assert.deepEqual(
    catalog.taskVariants({ original }, scope, [
      { ...request, sourceRevision: 's2' },
      { ...request, generation: '0:1' },
    ]).requested,
    [],
  );
});

test('retired profiles and formats preserve compatible work in either order', () => {
  const retired = { ...request, profile: 'legacy', sizeKey: '@legacy' };
  const removedFormat = { ...request, format: 'jpeg' };
  for (const old of [retired, removedFormat]) {
    for (const variants of [
      [old, request],
      [request, old],
    ]) {
      const result = catalog.taskVariants({ original }, scope, variants);
      assert.deepEqual(result.requested, [variant]);
      assert.equal(result.mismatch?.code, 'RESIZE_SIZE_INVALID');
    }
    assert.throws(() => catalog.taskVariants({ original }, scope, [old]), {
      code: 'RESIZE_SIZE_INVALID',
      retryable: false,
    });
  }
  assert.throws(
    () => catalog.taskVariants({ original }, scope, [retired, removedFormat]),
    { code: 'RESIZE_SIZE_INVALID' },
  );
});

test('malformed payloads cannot be treated as retired profiles', () => {
  for (const change of [
    { profile: 'legacy', sizeKey: '@card' },
    { profile: '', sizeKey: '@' },
    { format: '' },
    { recipe: 42 },
    { sourceRevision: undefined },
    { generation: '' },
  ]) {
    assert.throws(
      () =>
        catalog.taskVariants({ original }, scope, [
          request,
          { ...request, ...change } as MissingPreview,
        ]),
      { code: 'RESIZE_SIZE_INVALID', retryable: false },
    );
  }
});

test('the last fresh row of an identity wins, in any order', () => {
  const newer = {
    ...row,
    storageRef: 'newer',
    identity: 'wrong:stored:identity',
  };
  const older = { ...row, encodeSig: 'previous quality' };
  for (const previews of [
    [older, row, newer],
    [row, newer, older],
  ]) {
    assert.deepEqual(
      [...catalog.freshRows({ original, previews }, scope)],
      [[id, newer]],
    );
  }
});

test('a row of an old source, another recipe or scope, or a malformed one, is not fresh', () => {
  for (const change of [
    { sourceRevision: undefined },
    { origin: 'different' },
    { generation: '1:0' },
    { profileStamp: 'old' },
    { sizeKey: '360x270' },
    { pipeline: 'old' },
    { resizer: 'other' },
    { contentType: 'image/svg+xml' },
    { storageRef: null },
    { encodeSig: 'previous quality' },
    { encodeSig: undefined },
    { encodeSig: 42 },
    { contentType: 42 },
    { format: 'svg' },
    { sizeKey: null },
  ]) {
    const fresh = catalog.freshRows(
      { original, previews: [{ ...row, ...change } as Preview] },
      scope,
    );
    assert.equal(fresh.size, 0);
  }
});

test('only the renderer can supply measured dimensions when the stored original lacks them', () => {
  const media = {
    original: { ...original, width: undefined },
    previews: [row],
  };
  assert.equal(catalog.freshIdentities(media, scope).size, 0);
  assert.deepEqual(
    catalog.freshIdentities(media, scope, original),
    new Set([id]),
  );
});

// Recorded from the published 0.6.1 catalog. Neither saved rows nor queued jobs store a geometry.
test('unchanged 0.6.1 cover and inside profiles reuse rows and accept queued recipes', () => {
  for (const [mode, profileStamp, recipe] of [
    ['cover', 'a63bfe5b9049b4e7', '285371178ae9d4a9'],
    ['inside', '7c7eabe91c08adc0', 'f2455bde073842e6'],
  ] as const) {
    const next = new Catalog(
      {
        card: {
          mode,
          width: 360,
          height: 270,
          formats: ['webp'],
        },
      },
      makeImageConfig(),
      new PipelineRegistry(),
    );
    const saved = { ...row, profileStamp, encodeSig: recipe };
    const media = { original, previews: [saved] };
    assert.equal(next.freshRows(media, scope).get(id), saved);
    const { requested } = next.taskVariants(media, scope, [
      { ...request, recipe },
    ]);
    assert.equal(requested[0].geometry.mode, mode);
  }
});

test('one-sided inside profiles reject jobs made with the old sharpening rules', () => {
  for (const [bounds, recipe] of [
    [{ width: 360 }, 'f9416a3895dd4407'],
    [{ height: 270 }, '4799e13f0e265183'],
  ] as const) {
    const next = new Catalog(
      { card: { mode: 'inside', ...bounds, formats: ['webp'] } },
      makeImageConfig(),
      new PipelineRegistry(),
    );
    assert.throws(
      () => next.taskVariants({ original }, scope, [{ ...request, recipe }]),
      { code: 'RESIZE_SIZE_INVALID' },
    );
  }
});

test('config.animated changes the recipe of the animated formats alone', () => {
  const recipes = (animated: boolean) =>
    new Catalog(
      {
        thumb: {
          mode: 'inside',
          width: 200,
          formats: ['jpeg', 'webp', 'avif'],
        },
      },
      makeImageConfig({ animated }),
      new PipelineRegistry(),
    )
      .select(['thumb'])[0]
      .variants.map((v) => v.recipe);
  assert.deepEqual(recipes(false), [
    '085f7c07e963c548',
    '32922519b5e4d49d',
    '4945737f5a4db6ee',
  ]);
  assert.deepEqual(recipes(true), [
    '085f7c07e963c548',
    'e0b1cbfa32951802',
    '4945737f5a4db6ee',
  ]);
});
