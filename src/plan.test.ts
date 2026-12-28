// The pure plan: today's size rules (fit, own size, cover, a derived side, the caps, sharpening,
// animation), the decode box and the frame count, as plain values with no Sharp and no port.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SourceInfo } from './contracts/decoder.ts';
import type { VariantStep } from './contracts/pipeline.ts';
import { getPreviewIdentity } from './images.ts';
import {
  type CompiledVariant,
  decodeBox,
  framesToDecode,
  groupBySize,
  type PlanRules,
  planRules,
  planVariants,
} from './plan.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type { DeepPartial, ResizeConfig } from './types.d.ts';

const scope = { resizer: 'default', pipeline: 'default' };

function rules(
  override: DeepPartial<ResizeConfig> = {},
  pipeline: Parameters<typeof planRules>[2] = {},
): PlanRules {
  return planRules(makeImageConfig(override), scope, pipeline, ['gif', 'webp']);
}

function info(
  width: number,
  height: number,
  extra: Partial<SourceInfo> = {},
): SourceInfo {
  return { format: 'png', contentType: 'image/png', width, height, ...extra };
}

/** A cover rectangle or a one-sided inside bound. */
function size(
  width: number | undefined,
  height: number | undefined,
  format = 'jpeg',
): CompiledVariant {
  const sizeKey =
    width !== undefined && height !== undefined
      ? `${Math.round(width)}x${Math.round(height)}`
      : width !== undefined
        ? `${width}w`
        : `${height}h`;
  return {
    profile: sizeKey,
    sizeKey: `@${sizeKey}`,
    recipe: 'recipe',
    profileStamp: 'stamp',
    geometry:
      width === undefined
        ? { mode: 'inside', height: height as number, upscale: true }
        : height === undefined
          ? { mode: 'inside', width, upscale: true }
          : { mode: 'cover', width, height, upscale: true },
    format,
  };
}

const gallery = (format = 'jpeg'): CompiledVariant => ({
  profile: 'gallery',
  sizeKey: '@gallery',
  recipe: 'recipe',
  profileStamp: 'stamp',
  format,
  geometry: { mode: 'inside', width: 2000, height: 1200 },
});

/** The one size plan of a single request. */
function one(src: SourceInfo, request: CompiledVariant, r = rules()) {
  const [plan] = planVariants(src, [request], r);
  const { width, height, mode, sharpen } = plan.size;
  return { width, height, mode, sharpen };
}

const step: VariantStep = (img) => img;

test('explicit geometry defaults to no enlargement and is independent of pipeline steps', () => {
  const src = info(100, 80);
  const request = {
    ...size(300, 300),
    geometry: { mode: 'cover' as const, width: 300, height: 300 },
  };
  assert.deepEqual(one(src, request), {
    width: 80,
    height: 80,
    mode: 'cover',
    sharpen: true,
  });
  assert.deepEqual(
    one(src, request),
    one(src, request, rules({}, { steps: [step] })),
  );
  assert.deepEqual(
    one(src, { ...request, geometry: { ...request.geometry, upscale: true } }),
    { width: 300, height: 300, mode: 'cover', sharpen: true },
  );
  assert.deepEqual(
    one(src, {
      ...request,
      geometry: { mode: 'inside', width: 300, height: 300 },
    }),
    { width: 100, height: 80, mode: 'fill', sharpen: false },
  );
  assert.deepEqual(
    one(src, { ...request, geometry: { mode: 'inside', width: 50 } }),
    { width: 50, height: 40, mode: 'fill', sharpen: false },
  );
  assert.deepEqual(
    one(src, { ...request, geometry: { mode: 'inside', height: 160 } }),
    { width: 100, height: 80, mode: 'fill', sharpen: false },
  );
});

test('each animated size has the same frame budget alone and beside larger sizes', () => {
  const src = info(20, 20, { pages: 3, animated: true });
  const r = rules({
    animated: true,
    limits: { sourcePixels: 1300, inputPixels: 1300 },
  });
  const alone = planVariants(src, [size(10, undefined, 'webp')], r);
  const together = planVariants(
    src,
    [
      size(10, undefined, 'webp'),
      size(25, undefined, 'webp'),
      size(30, undefined, 'webp'),
    ],
    r,
  );
  assert.equal(alone[0].size.frames, 3);
  assert.deepEqual(
    together.map((p) => p.size.frames),
    [3, 2, 1],
  );
  assert.equal(together[0].size.key, alone[0].size.key);
  assert.equal(framesToDecode(together), 3);
});

test('portrait and landscape photos fill a card while the gallery preserves the full photo', () => {
  for (const [w, h, width, height] of [
    [600, 800, 600, 800],
    [1200, 600, 1200, 600],
    [6000, 4000, 1800, 1200],
  ]) {
    const src = info(w, h);
    assert.deepEqual(one(src, size(360, 270)), {
      width: 360,
      height: 270,
      mode: 'cover',
      sharpen: true,
    });
    assert.deepEqual(one(src, gallery()), {
      width,
      height,
      mode: 'fill',
      sharpen: false,
    });
  }
});

test('a single side keeps aspect ratio when the derived side would exceed the limit', () => {
  const r = rules({ limits: { resultDimension: 1000 } });
  assert.deepEqual(one(info(120, 480), size(800, undefined), r), {
    width: 250,
    height: 1000,
    mode: 'fill',
    sharpen: false,
  });
});

test('each plan carries the preview identity of its scope', () => {
  const listings = { resizer: 'listings', pipeline: 'wm' };
  const request = size(20, 20, 'webp');
  const [plan] = planVariants(
    info(100, 100),
    [request],
    planRules(makeImageConfig(), listings, {}, ['gif', 'webp']),
  );
  assert.equal(plan.variant, request);
  assert.equal(plan.identity, getPreviewIdentity(listings, '@20x20', 'webp'));
});

test('a size animates only for an animated source, with animate on, and only for animated formats', () => {
  const animatedSource = info(100, 100, { pages: 3, animated: true });
  const on = rules({ animated: true });
  assert.equal(on.animate, true);
  const [webp, jpeg] = planVariants(
    animatedSource,
    [size(10, undefined, 'webp'), size(10, undefined, 'jpeg')],
    on,
  );
  assert.equal(webp.size.key, jpeg.size.key);
  assert.equal(webp.size.animated, true);
  assert.equal(jpeg.size.animated, true);
  const reversed = planVariants(
    animatedSource,
    [jpeg.variant, webp.variant],
    on,
  );
  assert.strictEqual(reversed[0].size, reversed[1].size);
  assert.deepEqual(reversed[0].size, webp.size);

  const [alone] = planVariants(
    animatedSource,
    [size(20, undefined, 'jpeg')],
    on,
  );
  assert.equal(alone.size.animated, false);

  const [still] = planVariants(
    info(100, 100, { pages: 3, animated: false }),
    [size(10, undefined, 'webp')],
    on,
  );
  assert.equal(still.size.animated, false);

  const withBefore = rules({ animated: true }, { beforeSteps: [(b) => b] });
  assert.equal(withBefore.animate, false);
  const [stepped] = planVariants(
    animatedSource,
    [size(10, undefined, 'webp')],
    withBefore,
  );
  assert.equal(stepped.size.animated, false);
});

test('the decode box is the largest scale any plan needs', () => {
  const src = info(6000, 4000);
  const plans = planVariants(
    src,
    [gallery(), size(620, undefined), size(300, 300)],
    rules(),
  );
  assert.deepEqual(decodeBox(src, plans, { atLeastOwnSize: false }), {
    width: 1800,
    height: 1200,
  });
});

test('a raster box never exceeds the source; a vector box may', () => {
  const raster = info(100, 80);
  const covers = planVariants(
    raster,
    [size(300, 300)],
    rules({}, { steps: [step] }),
  );
  assert.equal(covers[0].size.mode, 'cover');
  assert.deepEqual(decodeBox(raster, covers, { atLeastOwnSize: false }), {
    width: 100,
    height: 80,
  });

  const vector = info(20, 10, { vector: true });
  const wide = planVariants(vector, [size(2000, undefined)], rules());
  assert.deepEqual(decodeBox(vector, wide, { atLeastOwnSize: false }), {
    width: 2000,
    height: 1000,
  });
});

test("with beforeSteps the box is at least the source's own size", () => {
  const src = info(6000, 4000);
  const plans = planVariants(src, [size(300, 300)], rules());
  assert.deepEqual(decodeBox(src, plans, { atLeastOwnSize: true }), {
    width: 6000,
    height: 4000,
  });
});

test("a vector box stays within the pixel budget, and not below the source's own size when that fits", () => {
  const boxOf = (width: number, height: number, scale: number) => {
    const vector = info(width, height, { vector: true });
    const plans = planVariants(
      vector,
      [size(Math.ceil(width * scale), undefined)],
      rules(),
    );
    return decodeBox(vector, plans, {
      atLeastOwnSize: true,
      pixelBudget: 1_000_000,
    });
  };
  assert.deepEqual(boxOf(100, 100, 2), { width: 200, height: 200 });
  assert.deepEqual(boxOf(200, 2000, 5), { width: 315, height: 3156 });
  assert.deepEqual(boxOf(1000, 1000, 1.1), { width: 1000, height: 1000 });
});

test('the box follows the capped sizes, not the requested ones', () => {
  const vector = info(100, 100, { vector: true });
  const plans = planVariants(vector, [size(9000, 9000)], rules());
  assert.deepEqual(decodeBox(vector, plans, { atLeastOwnSize: false }), {
    width: 5000,
    height: 5000,
  });
});

test('frames are 1 unless a plan animates, then bounded by pages, animationFrames and the pixel budget', () => {
  const limits = {
    ...makeImageConfig().limits,
    animationFrames: 64,
    sourcePixels: 10 * 100 * 100,
  };
  const on = rules({ animated: true, limits });
  const many = info(100, 100, { pages: 100, animated: true });
  const animatedPlans = planVariants(many, [size(10, 10, 'webp')], on);
  assert.equal(animatedPlans[0].size.animated, true);
  assert.equal(framesToDecode(animatedPlans), 10);

  const few = info(100, 100, { pages: 3, animated: true });
  assert.equal(
    framesToDecode(planVariants(few, [size(10, 10, 'webp')], on)),
    3,
  );

  const stillPlans = planVariants(many, [size(10, 10, 'jpeg')], on);
  assert.equal(stillPlans[0].size.animated, false);
  assert.equal(framesToDecode(stillPlans), 1);
});

test('the frame budget is divided by the larger of the source and the largest animated size', () => {
  const limits = {
    ...makeImageConfig().limits,
    animationFrames: 64,
    sourcePixels: 50_000_000,
    inputPixels: 50_000_000,
  };
  const on = rules({ animated: true, limits });
  const src = info(100, 100, { pages: 64, animated: true });
  // A width-only size enlarges: 3000×3000 per frame.
  const large = planVariants(src, [size(3000, undefined, 'webp')], on);
  assert.equal(large[0].size.animated, true);
  assert.equal(large[0].size.width, 3000);
  assert.equal(large[0].size.height, 3000);
  assert.equal(framesToDecode(large), 5);

  // A size no larger than the source: the source's own pixels count, capped by animationFrames.
  const small = planVariants(src, [size(100, 100, 'webp')], on);
  assert.equal(framesToDecode(small), 64);

  // A still size of the same task does not count: only animated sizes hold a stack.
  const mixed = planVariants(
    src,
    [size(100, 100, 'webp'), size(4000, undefined, 'jpeg')],
    on,
  );
  assert.equal(mixed[1].size.animated, false);
  assert.equal(framesToDecode(mixed), 64);
});

test('frames are capped by animationFrames and by the inputPixels side of the budget', () => {
  const src = info(100, 100, { pages: 100, animated: true });
  const frames = (limits: Partial<ResizeConfig['limits']>) =>
    framesToDecode(
      planVariants(
        src,
        [size(10, 10, 'webp')],
        rules({ animated: true, limits }),
      ),
    );
  assert.equal(frames({ animationFrames: 7 }), 7);
  assert.equal(frames({ inputPixels: 4 * 100 * 100 }), 4);
});

test('the decode box rounds a float product down to the exact side', () => {
  const src = info(100, 100);
  const plans = planVariants(src, [size(7, 7)], rules({}, { steps: [step] }));
  assert.deepEqual(decodeBox(src, plans, { atLeastOwnSize: false }), {
    width: 7,
    height: 7,
  });
});

test('equal sides with a different mode are separate size plans', () => {
  const src = info(400, 200);
  // The inside profile keeps 400×200 (fill); a 400×200 cover box is the same area, cover-cropped.
  const [byFit, byCover] = planVariants(
    src,
    [
      gallery(),
      {
        ...size(400, 200),
        geometry: { mode: 'cover', width: 400, height: 200 },
      },
    ],
    rules({}, { steps: [step] }),
  );
  assert.equal(byFit.size.width, byCover.size.width);
  assert.equal(byFit.size.height, byCover.size.height);
  assert.notEqual(byFit.size.mode, byCover.size.mode);
  assert.notEqual(byFit.size.key, byCover.size.key);
});

test('the decode box of an empty plan list is the smallest box', () => {
  assert.deepEqual(decodeBox(info(100, 80), [], { atLeastOwnSize: false }), {
    width: 1,
    height: 1,
  });
});

test("groupBySize puts each size's variants together, sizes in first-appearance order", () => {
  const src = info(200, 200);
  const r = rules({}, { steps: [step] });
  const plans = planVariants(
    src,
    [
      size(60, undefined),
      size(50, undefined),
      size(undefined, 60),
      size(40, undefined),
      size(undefined, 50),
    ],
    r,
  );
  assert.deepEqual(
    groupBySize(plans).map((p) => p.variant.sizeKey),
    ['@60w', '@60h', '@50w', '@50h', '@40w'],
  );
  // The input list is left as it is.
  assert.deepEqual(
    plans.map((p) => p.variant.sizeKey),
    ['@60w', '@50w', '@60h', '@40w', '@50h'],
  );
});

test('single and double bounds share inside sharpening, rounding and enlargement rules', () => {
  const src = info(100, 80);
  const sharpen = rules({
    encode: { sharpen: { inside: true, cover: false } },
  });
  for (const geometry of [
    { mode: 'inside', width: 50 },
    { mode: 'inside', height: 40 },
    { mode: 'inside', width: 50, height: 40 },
  ] as const) {
    const request = { ...gallery(), geometry };
    assert.deepEqual(one(src, request), {
      width: 50,
      height: 40,
      mode: 'fill',
      sharpen: false,
    });
    assert.equal(one(src, request, sharpen).sharpen, true);
    assert.equal(one(info(25, 20), request, sharpen).sharpen, false);
    assert.deepEqual(
      one(info(25, 20), {
        ...request,
        geometry: { ...geometry, upscale: true },
      }),
      { width: 50, height: 40, mode: 'fill', sharpen: false },
    );
  }
});
