// The fixed vectors of the preview signatures. A stored row's `origin` and `encodeSig` are compared
// against these recipes later. The 0.6 geometry/frame markers deliberately invalidate older rows;
// vectors below pin that new recipe, and the migration tests retain the old recipe separately.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { canonicalJson, encodeSignature, previewOrigin } from './signatures.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';

const ref = { key: 'originals/a1b2c3.jpg', visibility: 'private' };

const sha16 = (s: string): string =>
  createHash('sha256').update(s).digest('hex').slice(0, 16);

describe('canonicalJson', () => {
  test('canonicalJson sorts keys at every depth and drops undefined', () => {
    assert.equal(
      canonicalJson({ width: 4000, storageRef: ref, height: 3000 }),
      '{"height":3000,"storageRef":{"key":"originals/a1b2c3.jpg","visibility":"private"},"width":4000}',
    );
    assert.equal(
      canonicalJson({
        b: undefined,
        a: { d: 1, c: undefined },
        e: [{ g: 1, f: 2 }],
      }),
      '{"a":{"d":1},"e":[{"f":2,"g":1}]}',
    );
  });
});

describe('previewOrigin', () => {
  test('previewOrigin vectors', () => {
    assert.equal(
      previewOrigin(ref, { width: 4000, height: 3000 }),
      '8c64760b02a9f12a',
    );
    assert.equal(
      previewOrigin(
        { visibility: 'private', key: 'originals/a1b2c3.jpg' },
        { width: 4000, height: 3000 },
      ),
      '8c64760b02a9f12a',
    );
    assert.equal(
      previewOrigin(ref, { width: 3000, height: 4000 }),
      '85fe58ff22d3ce0c',
    );
    assert.equal(
      previewOrigin(
        { key: 'originals/ffff.jpg', visibility: 'private' },
        { width: 4000, height: 3000 },
      ),
      'bda63bc43f25605a',
    );
  });
});

describe('encodeSignature', () => {
  test('encodeSignature vectors on the default config', () => {
    const c = makeImageConfig();
    // The recipe itself, written out. A row signs the sharpen flag of its own geometry mode (the default
    // config sharpens cover rows only), and an animated format signs its animation settings.
    assert.equal(
      sha16(
        '{"animated":null,"encode":{"chromaSubsampling":"4:2:0","mozjpeg":true,"quality":88},"flatten":"#ffffff","format":"jpeg","geometryPolicy":"step-independent-v1","resultDimension":5000,"sharpen":true,"version":null}',
      ),
      encodeSignature(c, { format: 'jpeg', mode: 'cover' }),
    );
    assert.equal(
      sha16(
        '{"animated":{"animated":false,"animationFrames":64,"pixelBudget":50000000},"encode":{"effort":4,"quality":82},"flatten":null,"format":"webp","geometryPolicy":"step-independent-v1","resultDimension":5000,"sharpen":false,"version":null}',
      ),
      encodeSignature(c, { format: 'webp', mode: 'inside' }),
    );
    assert.equal(
      encodeSignature(c, { format: 'jpeg', mode: 'cover' }),
      '60c97c29e4219822',
    );
    assert.equal(
      encodeSignature(c, { format: 'jpeg', mode: 'inside' }),
      '4d06239c429bd663',
    );
    assert.equal(
      encodeSignature(c, { format: 'webp', mode: 'cover' }),
      '94243e9cc974c947',
    );
    assert.equal(
      encodeSignature(c, { format: 'webp', mode: 'inside' }),
      '257d1111c62c4992',
    );
    assert.equal(
      encodeSignature(c, { format: 'avif', mode: 'cover' }),
      '848f09ac699c8fbd',
    );
    assert.equal(
      encodeSignature(c, { format: 'avif', mode: 'inside' }),
      '3b9d95579a8900da',
    );
    // gif has no encode entry: `encode` is {}.
    assert.equal(
      encodeSignature(c, { format: 'gif', mode: 'cover' }),
      '8875b4b1e1834d75',
    );
    assert.equal(
      encodeSignature(c, { format: 'gif', mode: 'inside' }),
      'f9d6aa0d791882ed',
    );
    assert.equal(
      encodeSignature(c, { format: 'webp', mode: 'cover', version: 'v2' }),
      'a34f10bc8eba6e8d',
    );
  });

  test('encodeSignature changes only for the rows an input affects', () => {
    const cover = (format: string) => ({ format, mode: 'cover' as const });
    const inside = (format: string) => ({ format, mode: 'inside' as const });

    const quality70 = makeImageConfig({
      encode: { formats: { webp: { quality: 70 } } },
    });
    assert.equal(encodeSignature(quality70, cover('webp')), '2c9a4fad853360f8');
    assert.equal(encodeSignature(quality70, cover('jpeg')), '60c97c29e4219822');

    // The same options with their keys in another order sign the same.
    const reordered = makeImageConfig();
    reordered.encode.formats.webp = { effort: 4, quality: 82 };
    assert.deepEqual(Object.keys(reordered.encode.formats.webp), [
      'effort',
      'quality',
    ]);
    assert.equal(encodeSignature(reordered, cover('webp')), '94243e9cc974c947');

    const flattenWebp = makeImageConfig({
      encode: { flatten: { formats: ['jpeg', 'webp'] } },
    });
    assert.equal(
      encodeSignature(flattenWebp, cover('jpeg')),
      '60c97c29e4219822',
    );
    assert.equal(
      encodeSignature(flattenWebp, cover('webp')),
      'f250d3f5bb9cf417',
    );

    // `animated` counts for the animated formats only.
    const animated = makeImageConfig({ animated: true });
    assert.equal(encodeSignature(animated, cover('jpeg')), '60c97c29e4219822');
    assert.equal(encodeSignature(animated, cover('avif')), '848f09ac699c8fbd');
    assert.equal(encodeSignature(animated, cover('webp')), '5eb69e62836bf117');
    assert.equal(encodeSignature(animated, cover('gif')), '0283e11d040b03b6');

    // So does the animation frame cap.
    const frames = makeImageConfig({ limits: { animationFrames: 32 } });
    assert.equal(encodeSignature(frames, cover('jpeg')), '60c97c29e4219822');
    assert.equal(encodeSignature(frames, inside('jpeg')), '4d06239c429bd663');
    assert.equal(encodeSignature(frames, cover('avif')), '848f09ac699c8fbd');
    assert.equal(encodeSignature(frames, cover('webp')), '8962c1486f27cf91');
    assert.equal(encodeSignature(frames, inside('webp')), 'aaf3fc2fdebd9e2d');
    assert.equal(encodeSignature(frames, cover('gif')), 'a2211094970fd40f');

    // A row signs only the sharpen half of its own geometry mode: `sharpen.inside` changes inside rows only,
    // `sharpen.cover` cover rows only.
    const sharpenInside = makeImageConfig({
      encode: { sharpen: { cover: true, inside: true } },
    });
    assert.equal(
      encodeSignature(sharpenInside, cover('jpeg')),
      '60c97c29e4219822',
    );
    assert.equal(
      encodeSignature(sharpenInside, inside('jpeg')),
      '60c97c29e4219822',
    );
    const sharpenCover = makeImageConfig({
      encode: { sharpen: { cover: false, inside: false } },
    });
    assert.equal(
      encodeSignature(sharpenCover, cover('jpeg')),
      '4d06239c429bd663',
    );
    assert.equal(
      encodeSignature(sharpenCover, inside('jpeg')),
      '4d06239c429bd663',
    );
    // `sharpen: false` sharpens no row, as { cover: false, inside: false } does: they sign the same.
    const noSharpen = makeImageConfig({ encode: { sharpen: false } });
    assert.equal(encodeSignature(noSharpen, cover('jpeg')), '4d06239c429bd663');
    assert.equal(
      encodeSignature(noSharpen, inside('jpeg')),
      '4d06239c429bd663',
    );
  });

  test('the pixel budget counts for animated formats only', () => {
    const cover = (format: string) => ({ format, mode: 'cover' as const });
    const base = makeImageConfig();
    // The budget is min(limits.sourcePixels, limits.inputPixels): 50 000 000 on the defaults,
    // where sourcePixels is the smaller one.
    assert.equal(
      Math.min(base.limits.sourcePixels, base.limits.inputPixels),
      50_000_000,
    );

    // inputPixels below sourcePixels lowers the budget: animated rows change, jpeg does not.
    const lowInput = makeImageConfig({ limits: { inputPixels: 40_000_000 } });
    assert.equal(encodeSignature(lowInput, cover('jpeg')), '60c97c29e4219822');
    assert.notEqual(
      encodeSignature(lowInput, cover('webp')),
      encodeSignature(base, cover('webp')),
    );
    assert.notEqual(
      encodeSignature(lowInput, cover('gif')),
      encodeSignature(base, cover('gif')),
    );
    assert.equal(encodeSignature(lowInput, cover('webp')), 'c8f88e4db66d7ee6');
    assert.equal(encodeSignature(lowInput, cover('gif')), '7ae42a0f3e77ef6d');

    // inputPixels raised leaves the budget at sourcePixels: no row changes.
    const highInput = makeImageConfig({ limits: { inputPixels: 300_000_000 } });
    for (const format of ['jpeg', 'avif', 'webp', 'gif']) {
      assert.equal(
        encodeSignature(highInput, cover(format)),
        encodeSignature(base, cover(format)),
      );
    }

    // sourcePixels lowered lowers the budget too: animated rows change, jpeg does not.
    const lowSource = makeImageConfig({ limits: { sourcePixels: 40_000_000 } });
    assert.equal(encodeSignature(lowSource, cover('jpeg')), '60c97c29e4219822');
    assert.notEqual(
      encodeSignature(lowSource, cover('webp')),
      encodeSignature(base, cover('webp')),
    );
    assert.notEqual(
      encodeSignature(lowSource, cover('gif')),
      encodeSignature(base, cover('gif')),
    );

    // Only the budget is signed, not the limit that set it: the same min signs the same.
    assert.equal(
      encodeSignature(lowSource, cover('webp')),
      encodeSignature(lowInput, cover('webp')),
    );
    assert.equal(
      encodeSignature(lowSource, cover('gif')),
      encodeSignature(lowInput, cover('gif')),
    );
  });

  test('limits.sourceBytes is not signed', () => {
    const cover = (format: string) => ({ format, mode: 'cover' as const });
    const small = makeImageConfig({ limits: { sourceBytes: 1 } });
    for (const format of ['jpeg', 'webp']) {
      assert.equal(
        encodeSignature(small, cover(format)),
        encodeSignature(makeImageConfig(), cover(format)),
      );
    }
  });

  test('limits.failOn is not signed: changing it regenerates nothing', () => {
    const cover = (format: string) => ({ format, mode: 'cover' as const });
    const lax = makeImageConfig({ limits: { failOn: 'none' } });
    const strict = makeImageConfig({ limits: { failOn: 'warning' } });
    for (const format of ['webp', 'jpeg']) {
      assert.equal(
        encodeSignature(lax, cover(format)),
        encodeSignature(strict, cover(format)),
      );
      assert.equal(
        encodeSignature(lax, cover(format)),
        encodeSignature(makeImageConfig(), cover(format)),
      );
    }
  });
});
