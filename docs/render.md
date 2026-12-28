# Rendering

How a preview gets its size, what it costs in memory, and how to add an input format.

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

- An SVG is drawn in a separate process, at its own size or larger. Profiles that enlarge it use a second, larger drawing.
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

Pipeline steps need copies: `beforeSteps` count the decoded source twice, and `steps` add two copies of the preview. Memory that a step allocates itself is not counted.

**`limits.previewMemoryBytes`** refuses a preview whose prediction is over the limit, before it is decoded where possible. That preview fails with `RESIZE_SOURCE_TOO_LARGE` and is not tried again. The other previews of the task are still made.

The limit does not cover the encoder. For a 4000-pixel photo with a prediction of 43 MB, we measured up to 160 MB for JPEG and WebP and 440 MB for AVIF. Add this, the bytes of the original, and everything that runs at the same time.

## A decoder of your own

A decoder adds an input format, such as PDF. Pass it in `decoders` in every process, and add its format to `upload.formats`. Your decoders are asked before the built-in ones.

```ts
import { type DecodeBox, type RenderOptions, SourceDecoder, type SourceInfo } from '@adaptivestone/framework-module-resize/drivers.js';
import { ResizeMediaError } from '@adaptivestone/framework-module-resize/errors.js';
import type { Raster } from '@adaptivestone/framework-module-resize/pipeline.js';
import { drawFirstPage, pageSize } from './pdf.ts'; // your PDF library

export class PdfDecoder extends SourceDecoder {
  readonly formats = ['pdf'];

  async inspect(bytes: Buffer): Promise<SourceInfo> {
    if (bytes.toString('latin1', 0, 5) !== '%PDF-') {
      throw new ResizeMediaError('not a PDF', { code: 'RESIZE_SOURCE_FORMAT_UNSUPPORTED', retryable: false });
    }
    const { width, height } = await pageSize(bytes);
    return { format: 'pdf', contentType: 'application/pdf', width, height, vector: true };
  }

  async render(bytes: Buffer, box: DecodeBox, { signal, limits }: RenderOptions): Promise<Raster> {
    const { data, width, height } = await drawFirstPage(bytes, box, { signal, seconds: limits.processingTimeoutSeconds });
    return { data, info: { width, height, channels: 4 } };
  }
}
```

| Member | What it must do |
|---|---|
| `formats` | The format ids. One of them is stored as `original.format` |
| `inspect(bytes, limits)` | Read the size without drawing. For bytes of another format throw `RESIZE_SOURCE_FORMAT_UNSUPPORTED`, and the next decoder is asked. Any other error is final. Return `format`, `contentType`, `width`, `height`, and if they apply `pages`, `animated` and `vector` |
| `render(bytes, box, { limits, signal, source, frames })` | Return upright 8-bit sRGB pixels, at least as large as `box`. It can be called more than once for one task |
| `publicOriginals` | Optional. `true` allows public originals of this format. Set it only if a browser can open such a file safely |
| `verify()` | Optional. Throw at startup when the decoder cannot work |

- `vector: true`: the source has no fixed pixel size, so `box` can be larger than `width` × `height`. Without it, never enlarge: return the source's own size when it is smaller than `box`.
- `width` and `height` are the size as a viewer shows it, with the rotation applied.
- For an animation stack `frames` frames from top to bottom in `data`, and set `info.frames`, `info.delay` and `info.loop`.
- For a damaged file throw a `ResizeMediaError` with the code `RESIZE_SOURCE_DAMAGED` and `retryable: false`. Any other error is tried again.
- The module sets no time limit here: stop by yourself after `limits.processingTimeoutSeconds`, and when `signal` aborts.

## An image engine of your own

The engine resizes and encodes. The default is `SharpEngine`. To replace it, pass `engine` to the Resizer, in every process that renders or calls `verify()`. Extend `ImageEngine` from `…/drivers.js`, or pass an object of the same shape.

| Member | What it must do |
|---|---|
| `id` | A fixed name. Another `id` makes all previews again |
| `formats` | The format ids that `encode()` writes |
| `animatedFormats` | Those that it writes with all frames, or `[]` |
| `resize(frame, { width, height, mode, sharpen, coverBox? }, { limits, signal? })` | Return one frame of exactly `width` × `height`: 8-bit sRGB, 3 channels, or 4 with alpha. `mode: 'fill'` scales the whole frame, `'cover'` fills and crops the centre |
| `encode(raster, { format, options, background? }, { limits, signal? })` | Return `{ data, format, contentType, width, height }`, with the size of one frame. `options` is `encode.formats[format]`. With `background`, put the image on this colour first. Throw for a format that you do not write |
| `verify({ formats, encode, limits })` | Optional. Check the settings at startup. `formats` are the ones that the profiles use |

- Do not write to the input: several formats use the same raster.
- Calls run at the same time, up to `concurrency`.
- Apply `limits.processingTimeoutSeconds` yourself.
- `coverBox` comes only after `beforeSteps`. You can ignore it.
- If your pixels are premultiplied by alpha, set `info.premultiplied`.
- Never return SVG, HTML or XML as a preview: it is refused.
