# Rendering

How a preview gets its size, and what it costs in memory.

## Sizes

| Profile | 600×800 photo |
|---|---|
| `{ mode: 'cover', width: 360, height: 270 }` | 360×270, top and bottom cropped |
| `{ mode: 'inside', width: 360, height: 270 }` | 203×270, the whole image, no background added |
| `{ mode: 'inside', width: 300 }` | 300×400 |

- Without `upscale: true` a preview is never larger than its source. A 100×80 source in a 300×300 `cover` box gives 80×80.
- Both sides stay within `limits.resultDimension`.
- All profiles of a pipeline share one decoded raster, sized for the largest of them. A small preview is the same whether it is made alone or with the others. The price: next to an 1800-pixel gallery, a 360×270 card of a 4000×3000 photo is made from an 1800×1350 raster. Put very large profiles on their own pipeline to avoid this.
- A new or changed profile does not remake the previews of the others. To remake them all, call `invalidate()` or change the pipeline's `version`.

## SVG

- An SVG is measured and drawn in a separate process, which takes about 0.15 seconds to start. It is stopped after `limits.processingTimeoutSeconds`. At most four such processes run at once, and other SVG files wait.
- It is drawn at its own size or larger. Profiles that enlarge it use a second, larger drawing.
- Sizes in `mm`, `in` and `pt` count at 72 dpi.
- An SVG without a `viewBox` and without a full size cannot be enlarged: the drawing stays small in a corner. Add a `viewBox`.

## Animation

- `animated: true` keeps the frames of GIF and WebP previews of a GIF or WebP source, on pipelines without steps. All other previews show the first frame.
- An animated preview has at most `limits.animationFrames` frames, and fewer when all frames together would be over `limits.sourcePixels`.
- An animation with an EXIF orientation gives still previews.
- A TIFF with several pages gives a preview of its first page.

## Memory

A preview needs memory for raw pixels, at 4 bytes per pixel:

```text
4 bytes × frames × (pixels of the decoded source + pixels of the preview)
```

Example: a 160×160 animated preview of a 1000×1000 GIF with 48 frames needs 4 × 48 × (1,000,000 + 25,600), about 197 MB.

The decoded source is:

- full size, for an animation, and for every source on a pipeline with `beforeSteps`;
- its own size or larger, for an SVG;
- near the size of the largest profile of the pipeline, for any other image.

A preview that has exactly the size of the decoded source, and is not sharpened, uses the same pixels: count them once.

Pipeline steps need copies: `beforeSteps` count the decoded source twice, and `steps` add two copies of the preview. Memory that a step allocates itself is not counted.

**`limits.previewMemoryBytes`** refuses a preview that needs more than the limit, before it is decoded where possible. That preview fails with `RESIZE_SOURCE_TOO_LARGE` and is not tried again. The other previews of the task are still made. The other profiles do not count here: a preview that does not fit beside them gets a decode of its own size. So a 1600×1200 `inside` preview of a photo needs 4 × 1,920,000 bytes (7.7 MB), and a `cover` preview of that size about twice as much, because it is sharpened. On a pipeline with `beforeSteps` the other profiles do count: all its previews are made from one raster, as large as the largest of them needs.

The limit does not cover the encoder. For a 4000-pixel photo with a prediction of 43 MB, we measured up to 160 MB for JPEG and WebP and 440 MB for AVIF. Add this, the bytes of the original, and everything that runs at the same time.
