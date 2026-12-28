# Rendering profiles

```ts
const profiles = {
  card: { mode: 'cover', width: 360, height: 270 },
  gallery: { mode: 'inside', width: 1200, height: 800 },
  column: { mode: 'inside', width: 620 },
  strip: { mode: 'inside', height: 400 },
} as const;
```

Use `cover` for a centre crop that fills the frame and `inside` to preserve the
whole image within one or both bounds. A 360×270 card cut from a 600×800 portrait
fills the frame. A 360×270 `inside` preview keeps the entire portrait at 203×270
without adding a background. Both sides respect `limits.resultDimension`, including
the calculated side of a one-bound profile.

Enlargement is opt-in. With the default `upscale: false`, a 100×80 source in a
300×300 cover box produces 80×80. Sharpening defaults to on for resized `cover`
images and off for all `inside` images. See the [0.7 migration](../UPGRADING.md#from-061-to-070)
before changing a one-sided profile.

## Consistent sampling

The largest scale required by any profile on the same pipeline determines the shared
raster size. For example, with the profiles above, `card` uses the same intermediate
size alone, alongside `gallery`, and when `gallery` is cached. The renderer only encodes
missing requested outputs. For fixed source bytes, catalog, settings, decoder and
engine versions, deterministic steps give the same pixels across those requests.
Encoded files can still differ across codec versions or thread settings.

Raster `beforeSteps` see the full upright source. After a crop the renderer recalculates
the shared size from the resulting dimensions.

An SVG is rasterized at its natural size for every profile that needs no more. The profiles that
enlarge it share a second raster, sized for the largest of them. So an enlarged profile never
changes or slows a smaller one, and if it fails the smaller ones are still stored. A request for
both kinds renders the SVG twice. With `beforeSteps`, which run once, one raster of at least the
natural size serves all profiles. A source sized in fractions of a pixel can get a larger raster,
because its previews round a side up: 17×66 for 16.5×64, and 1333×2 for a thin 1000×1.5.

An enlarged scale is subject to side and pixel limits. For a source sized in whole pixels it is
rounded up until both sides are whole pixels, because a partly covered edge pixel shows as a light
line. A 300×200 source for a 1000-pixel preview is rasterized at 1002×668. Sides without a common
divisor need a whole multiple of the natural size. The drawing is scaled as a vector and its `pt`,
`mm` and `in` lengths keep their proportions, except in a source sized in fractions of a pixel, such
as 10.5×10.5. There they grow with the square of the scale. A small source in fractions of a `mm` or
`pt` can come out slightly soft when enlarged, because its scale is counted in whole pixels. An SVG
without a `viewBox` and without a full size of its own cannot be enlarged: its drawing stays at its
own size in a corner. Give it a `viewBox`.

A vector decoder of your own is called the same way: once for the outputs up to its own size and
once for the enlarged ones. Its box stays within `min(limits.sourcePixels, limits.inputPixels)`,
divided by the most frames any output of that call can have. An output that needs more is enlarged
from it.

Large siblings may increase memory use and render time for a small request. For a
4000×3000 photo, a lone 360×270 card can use a 360×270 intermediate. Adding an
1800-pixel-wide gallery to its pipeline raises that to 1800×1350 even for a card
request. Separate pipelines isolate this cost. Changing siblings leaves existing
previews cached. Bump the pipeline version or invalidate them to refresh sampling.

Use `meta.scale` for source coordinates and `steps` for effects in output pixels.
After a size-changing `beforeStep`, the renderer plans the output in natural source units.
For example, cropping a 100×100 SVG to its left half gives a natural size of 50×100
even when the shared raster was 400×400. Enlargement remains opt-in.

## Animation and resource limits

Both upload and adoption check `limits.sourcePixels` against one frame. The original
keeps all of its bytes. Each animated size has its own frame count, bounded by the source's frames,
`limits.animationFrames`, and the pixel budget at the larger of source and output
frame size. Asking for another, larger preview cannot shorten a smaller preview.
When animation is enabled the renderer decodes the required raster frames at source
size within its pixel budget. Resizing each frame separately keeps the first frame
stable when a still output is requested alongside an animation. Each output stack
and its delays are truncated to that size's independent limit. Multi-page
TIFFs are documents, not animations, and render their first page by default.
Animation limits also participate in the recipe for formats advertised by a custom
engine's `animatedFormats` when animation is enabled.

The render scheduler also bounds the sum of concurrent raw pixel work using
`min(limits.sourcePixels, limits.inputPixels)`, conservatively reserving three
output stacks when variant steps need their own input and result. An output that
exceeds this scheduling budget runs alone. The decoded source has a separate
source budget. This bounds raw raster work, not native encoder allocations or
arbitrary allocations inside application steps; size worker memory accordingly.

Set `limits.previewMemoryBytes` to refuse a preview that would hold too many raw pixels. The
renderer predicts it from the header, before it decodes a pixel:

```text
4 bytes × frames × (pixels of the decoded source + pixels of the preview)
```

A 160×160 animated preview of a 1000×1000 GIF with 48 frames needs 4 × 48 × (1,000,000 + 25,600),
about 197 MB. The size of the decoded source depends on its kind:

- With `animated: true` an animated source is decoded at its own size, on a pipeline without
  `steps`. So is any source with `beforeSteps`.
- An SVG is drawn at its own size or larger, even for a small preview.
- Any other photo is decoded near the size of the largest profile on its pipeline that is within the
  limit. A preview that does not fit beside that raster is decoded on its own.

A preview of exactly the decoded size needs no pixels of its own. Pipeline steps hold copies. The
`steps` add an input and a result of the preview's size. With `beforeSteps` the decoded source
counts twice. Each preview is then checked after them, from the size they return. What a step
allocates or returns is not counted itself. The previews after `beforeSteps` share one raster, so
next to a large profile a preview can need more than it would alone.

A preview over the limit fails with `RESIZE_SOURCE_TOO_LARGE` and is not retried. The others are
still made, so a JPEG of a refused animation is stored. The frame count is the one left after
`limits.animationFrames` and the pixel budget. Previews that would need more than the limit together
render in turn, and a still is decoded apart from an animation.

The limit covers raw pixels, not the whole process. Encoders need memory of their own, and it
depends on the format. In our measurements an animated WebP took up to a quarter more than the
prediction. A 4000-pixel photo took up to 160 MB as JPEG or WebP and 440 MB as AVIF, for a
prediction of 43 MB. Leave room for that, for the original's bytes, and for each task or inline
`ensure()` that runs at the same time.

`verify()` gives custom image engines the selected `formats`, `encode`, and
`limits` settings. Existing hooks that ignore arguments still work. Sharp probes
each encoder selected by a profile with a tiny raster, so invalid codec options
(such as JPEG quality 101 or HEIC without compression) fail at startup as
`ResizeConfigError` rather than consuming retries for every media record. The
probe makes no storage request and does not execute pipeline steps. Every format
used by a profile must be included in startup verification.
