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

With SVG `beforeSteps`, the decoder chooses one density for the pipeline's entire
configured catalog, subject to renderer and pixel limits. Requesting a subset or
finding some previews cached leaves the step's input unchanged. Only missing requested
outputs are encoded. A large upscaled profile can increase the work for smaller ones.
Give it a separate pipeline if needed. Bump the pipeline version when changing its
largest scale if existing previews should reflect that change.

Use `meta.scale` for source coordinates and `steps` for effects in output pixels.
After a size-changing `beforeStep`, the renderer plans the output in natural source units.
For example, cropping a 100×100 SVG to its left half gives a natural size of 50×100
even when the shared raster was 400×400. Enlargement remains opt-in.

Each animated size has its own frame count, bounded by the source's frames,
`limits.animationFrames`, and the pixel budget at the larger of source and output
frame size. Asking for another, larger preview cannot shorten a smaller preview.
The decoder reads the maximum required count within its source budget; each output
stack and its delays are truncated to that size's independent limit. Multi-page
TIFFs are documents, not animations, and render their first page by default.
Animation limits also participate in the recipe for formats advertised by a custom
engine's `animatedFormats` when animation is enabled.

The render scheduler also bounds the sum of concurrent raw pixel work using
`min(limits.sourcePixels, limits.inputPixels)`, conservatively reserving three
output stacks when variant steps need their own input and result. An output that
exceeds this scheduling budget runs alone. The decoded source has a separate
source budget. This bounds raw raster work, not native encoder allocations or
arbitrary allocations inside application steps; size worker memory accordingly.

`verify()` gives custom image engines the selected `formats`, `encode`, and
`limits` settings. Existing hooks that ignore arguments still work. Sharp probes
each encoder selected by a profile with a tiny raster, so invalid codec options
(such as JPEG quality 101 or HEIC without compression) fail at startup as
`ResizeConfigError` rather than consuming retries for every media record. The
probe makes no storage request and does not execute pipeline steps. Every format
used by a profile must be included in startup verification.
