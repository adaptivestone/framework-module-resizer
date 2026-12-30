# @adaptivestone/framework-module-resize

Store an image once. Get WebP, JPEG or AVIF previews of it, made with [Sharp](https://sharp.pixelplumbing.com/), inline or in a background worker. It works with the Adaptivestone framework and in plain Node.

- Guide: https://framework.adaptivestone.com/docs/resize. The guide and GitHub describe the newest release. This file matches the version you installed.
- Coding agents: start with [`AGENTS.md`](./AGENTS.md).
- Before you upgrade, read [`UPGRADING.md`](https://github.com/adaptivestone/framework-module-resizer/blob/main/UPGRADING.md): it lists what to change before you run `npm i`.
- An error code: see [Error codes](#error-codes).

## Install

Node 24 or later.

```bash
npm i @adaptivestone/framework-module-resize
```

Every peer dependency is optional. Install the ones you use:

| You use | Install |
|---|---|
| `…/framework.js` | `@adaptivestone/framework` 5.1 or later, `mongoose` 9 |
| `…/drivers/mongo.js` | `mongoose` 9 |
| S3 storage | `@aws-sdk/client-s3` 3.572 or later, but not 3.729 to 3.734. For `signedUrl()` also `@aws-sdk/s3-request-presigner` |
| SQS queue | `@aws-sdk/client-sqs` 3.572 or later |

## Quick start

These steps are for a framework app. For plain Node see [Without the framework](#without-the-framework).

**1. Create the files.** The command overwrites nothing unless you add `--force`.

```bash
npx --no -- resize-scaffold --inline   # src/resizer.ts and src/config/resize.ts
```

**2. Name your previews** in `src/resizer.ts`. Construct the Resizer once, here, and import this file where you need it.

```ts
import { FrameworkResizer } from '@adaptivestone/framework-module-resize/framework.js';

export const resizer = new FrameworkResizer({
  profiles: {
    card: { mode: 'cover', width: 360, height: 270 },
    gallery: { mode: 'inside', width: 1200, height: 800, formats: ['avif', 'webp'] },
  },
});
```

**3. Set the storage** in `src/config/resize.ts`:

```ts
import type { FrameworkResizeConfig } from '@adaptivestone/framework-module-resize/framework.js';

export default {
  mediaModelName: 'File', // the name of your media model
  storage: { driver: 'local', rootDir: './var/media', publicBaseUrl: '/media' },
  queue: false, // no background worker
} satisfies FrameworkResizeConfig;
```

Serve exactly `rootDir` at `publicBaseUrl`, with a reverse proxy or a CDN. Never serve a parent directory: the private originals are next to it, in `./var/media-private`.

**4. Add the image fields** to your media model, and keep `minimize: false` (the default of the framework's `BaseModel`):

```ts
import { resizeMediaSchemaFragment } from '@adaptivestone/framework-module-resize/framework.js';

// in the model class:
// static get modelSchema() { return { ...ownFields, ...resizeMediaSchemaFragment } as const; }
```

**5. Check the setup at boot,** after `Server.init()`:

```ts
await resizer.verify(); // rejects on a wrong config, a missing index or a missing package
```

It does not contact S3 or SQS: test the buckets, the queue and the credentials yourself.

**6. Upload, render, read:**

```ts
const original = await resizer.uploadOriginal({ body: buffer }); // private by default
const file = await File.create({ original });

const report = await resizer.ensure(file.id, ['card', 'gallery']); // renders now
if (!report.ok) console.warn(report.issues);

const fresh = await File.findById(file.id).orFail(); // reload: the previews are in the database
const src = resizer.url(fresh, 'card'); // '/media/….webp'
```

### Add a background worker

1. Run `npx --no -- resize-scaffold`. It adds `src/models/ResizeTask.ts` and `src/commands/ResizeWorker.ts`.
2. In `src/config/resize.ts` remove `queue: false` and add:

   ```ts
   queues: { default: { driver: 'database' } },
   ```

3. Create the indexes of the `ResizeTask` model in a migration: `await this.app.getModel('ResizeTask').createIndexes()`. The module never creates an index, and the worker does not start without them.
4. Run the worker as its own process: `npm run cli ResizeWorker`. For several queues: `npm run cli ResizeWorker -- --queue=default --queue=bulk`.

`ensure()` now queues the work instead of rendering it.

**Deploy order:** indexes, then workers, then the API. A worker must know a new profile or pipeline before the API asks for it. Use the same image settings and pipelines in every process: two versions replace each other's previews.

In CI, `npx --no -- resize-scaffold --check` fails when a scaffolded file is missing or broken. Add `--inline` for an app without a worker. It checks files and imports only.

## Usage

### Profiles

A profile is a named preview. All profiles are in code, and a request only picks a name. Never build a profile from client input.

| Field | Default | Meaning |
|---|---|---|
| `mode` | required | `'cover'` fills the box and crops the centre; it needs both sides. `'inside'` keeps the whole image within one or both sides |
| `width`, `height` | | Integers from 1 to `limits.resultDimension` |
| `upscale` | `false` | Allow a preview larger than its source |
| `formats` | `['webp']` | One preview per format, best first. Each needs an [`encode.formats`](#config-reference) entry |
| `pipeline` | `'default'` | The [pipeline](#config-reference) that makes it |
| `stale` | `'never'` | `'same-source-and-pipeline'`: after a change of encoder quality, serve the old preview until the new one is ready |

A name has letters, digits, `_` and `-`. Both modes keep the proportions. A 100×60 source in an 80×80 box gives 60×60 with `cover` and 80×48 with `inside`. With `width: 620` alone it stays 100×60, or becomes 620×372 with `upscale: true`.

| Call | What it does |
|---|---|
| `read(media, names)` | Returns the stored previews of a loaded document. Synchronous, starts no work |
| `url(media, name)` | Returns the first ready URL, or `undefined`. Synchronous, starts no work |
| `ensure(id, names, options?)` | Makes the missing previews: in the queue when the Resizer has one, else inline. Choose with `{ mode: 'inline' }` or `{ mode: 'queue', queue? }` |
| `readAndQueue(media, names, queue?)` | `read()`, and queues what is missing. Returns the report of `ensure()` with the rows of `read()` in `view` |

`names` is one name or a list. An unknown name throws `RESIZE_SIZE_INVALID`. `read()` and `url()` need a ready Resizer: call `await resizer.verify()` or `await resizer.ready()` first.

`read()` returns one row per profile and format, with `profile`, `format` and `status`:

| `status` | Other fields | Meaning |
|---|---|---|
| `ready`, `stale` | `url`, `contentType`, `width?`, `height?` | Show it. `stale` comes only when the profile allows it |
| `missing` | | Not made yet |
| `unavailable` | `reason` | `no-original`: the document has no original. `projection`: the query left out a field. `url`: the storage gave no URL |

Build the response for your client from these rows:

```ts
const images = resizer
  .read(file, ['card', 'gallery'])
  .filter((row) => 'url' in row) // 'ready' or 'stale'
  .map(({ profile, format, url, width, height }) => ({ profile, format, url, width, height }));
```

A list query must select the fields that the module reads:

```ts
import { resizeMediaPaths } from '@adaptivestone/framework-module-resize/framework.js';

const files = await File.find().select(['title', ...resizeMediaPaths]);
```

`ensure()` returns a report:

- `ok`: every preview is stored, or the queue accepted it.
- `ready`: every preview is stored.
- `results`: one row per profile and format. `issues`: only the rows that failed.

| `status` in `results` | Meaning |
|---|---|
| `alreadyReady`, `created` | Stored. The row is in `preview` |
| `accepted` | The queue has the task `taskId` |
| `unconfirmed` | The queue did not confirm the task. Stored previews are still served |
| `superseded` | The original changed, the previews were invalidated, the document is gone, or another process wrote these previews at that moment. Reload the document, and call `ensure()` again if one is missing |
| `failed` | Not made |

The last three have `reason` (an [error code](#error-codes) or a short word) and `retryable`. One failed preview does not throw. A wrong setup or an unknown name does.

The module writes to the database, not to your object: reload the document after `ensure()`.

**To replace an image** without a gap, such as an avatar: save the new original on a new document, wait until every row of `read()` for it is `ready`, then switch the user to it.

### Stored originals: SVG and `namespace`

`uploadOriginal()` checks a file, stores its bytes unchanged and returns the `original` object. It creates no document and queues no work. Save the whole object, and the whole new object for every replacement.

| Option | Default | Meaning |
|---|---|---|
| `body` | required | A `Buffer` or `Uint8Array` |
| `visibility` | `'private'` | Keep originals private. `'public'` gives the original a public URL |
| `namespace` | | A key prefix, such as `'avatars'`. Previews inherit it, so it is in public URLs: put no user id or secret in it. It is not access control |
| `accept` | | Narrows the `upload` settings for this call: `formats`, `maxBytes`, `minWidth`, `minHeight` |

A refused file throws a `ResizeOriginalError`. With `retryable: false` the file is bad: refuse it. With `true` there is no verdict: try again.

**SVG** is accepted only when `upload.formats` lists `'svg'`. It is an input format only: its previews are normal raster images. An SVG can hold scripts, and the module does not clean it, so an SVG original must be private and a public upload is refused.

**To give a private original to an authorized user,** use `resizer.storage.signedUrl(original.storageRef, ttlSeconds)` with S3. With local storage, send the bytes of `resizer.storage.download(original.storageRef)` from your own route with `Content-Disposition: attachment`.

### `adoptOriginal()`

Use an object that is already in your storage, without a new upload:

```ts
import { hasOriginal } from '@adaptivestone/framework-module-resize';

if (!hasOriginal(file)) {
  file.original = await resizer.adoptOriginal({ storageRef: { bucket: 'media-private', key: 'old/cat.jpg' } });
  await file.save();
}
```

- `storageRef` is `{ bucket, key }` for S3 and `{ path, visibility }` for local storage. Build it from your own records, never from client input: a client could name another user's file, and the module would publish previews of it.
- It downloads the object, decodes the first frame and returns the `original`. It writes and queues nothing.
- Every call returns a new `sourceRevision`. Save the result once: a new revision makes all previews again.
- The size limit is `maxBytes`, by default `limits.sourceBytes`. `upload.maxBytes` and `upload.formats` do not apply.
- It needs about the size of the object in memory with local storage, and 2.3 to 3.3 times its size with S3. Adopt large objects a few at a time.
- The download has no time limit. For S3 pass your own `S3Client` with `requestHandler: { socketTimeout: 5000 }`.
- Never adopt a preview's own file. Copy it to a new key first.
- Test with `hasOriginal(file)`, not with `if (file.original)`: a Mongoose document returns `{}` for an original that was never set.

### Hooks

Pass `hooks: { onTaskDeadLettered: fn }`, or call `resizer.hook('onTaskDeadLettered', fn)`. The module waits for each hook in turn, so keep them short. An error in a hook is logged and changes nothing.

| Hook | When |
|---|---|
| `onPreviewGenerated(preview, { mediaId })` | A preview is stored, also inline |
| `onPreviewReplaced(removed, { mediaId })` | A preview file is no longer used, also inline: a write replaced it, or the document changed before a new one could be recorded. With `cleanup: true` do not delete the file here |
| `afterTaskComplete(task)` | A task completed |
| `onTaskFailed(task, error)` | An attempt failed and will be retried |
| `onTaskDeadLettered(task, error)` | A task is dead: no more attempts |

`task` has `taskId`, `resizer`, `queue`, `mediaId`, `pipeline`, `previews` and `attempts`. The types are `HookName` and `HookSignatures` in `…/pipeline.js`.

## Without the framework

One config object and one call:

```ts
import mongoose from 'mongoose';
import { createResizer, runWorker } from '@adaptivestone/framework-module-resize';
import { File } from './models/file.ts'; // your media model; its schema spreads resizeMediaSchemaFragment

await mongoose.connect(process.env.MONGO_URL ?? '');

export const resizer = await createResizer(
  {
    storage: { driver: 'local', rootDir: './var/media', publicBaseUrl: '/media' },
    database: { driver: 'mongo', connection: mongoose.connection, mediaModel: File },
    queues: { default: { driver: 'database' } }, // leave out for inline only
  },
  { profiles: { card: { mode: 'cover', width: 360, height: 270 } } },
);

// In the worker process:
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
await runWorker({ resizers: [resizer], signal: stop.signal });
```

- `resizeMediaSchemaFragment` and `resizeMediaPaths` are in `…/drivers/mongo.js`. Create your schema with `{ minimize: false }`.
- The config takes the [image settings](#config-reference) and the sections `storage`, `database`, `queue`, `queues` and `coordination`. Profiles go in the second argument.
- `createResizer()` runs `verify()` before it returns.
- Create the indexes in a migration, before the first task:

```ts
import { createResizeModels } from '@adaptivestone/framework-module-resize/drivers/mongo.js';

const { ResizeTask, ResizeLock } = createResizeModels(mongoose.connection);
await ResizeTask.createIndexes();
await ResizeLock.createIndexes();
```

`runWorker()` resolves `true` after a stop, and `false` at once when no Resizer has a queue. Its options:

| Option | Default | Meaning |
|---|---|---|
| `resizers` | all registered | The Resizers to serve. `createResizer()` registers none, so pass them. On SQS list every Resizer that uses the queue |
| `queue` | `'default'` | A queue name or a list |
| `signal` | required | Abort it to stop the worker |
| `stopGraceMs` | no limit | See [Stopping a worker](#stopping-a-worker) |
| `sharp` | | `{ concurrency, cache }`: Sharp's settings for this process |
| `logger` | `console` | |

**Without a config object** build the parts yourself:

```ts
import { Resizer } from '@adaptivestone/framework-module-resize';
import { LocalFsStorage } from '@adaptivestone/framework-module-resize/drivers/fs.js';
import { mongoParts } from '@adaptivestone/framework-module-resize/drivers/mongo.js';

export const resizer = new Resizer({
  storage: new LocalFsStorage({ rootDir: './var/media', publicBaseUrl: '/media' }),
  ...mongoParts(mongoose.connection, { mediaModel: File }), // media, locks, tasks
  profiles: { card: { mode: 'cover', width: 360, height: 270 } },
});
await resizer.verify();
```

Call `mongoParts()` once per process. For inline work only, pass `media: new MongoMediaStore({ model: File })` instead of it.

### Resizer options

`new FrameworkResizer()`, `createResizer()` and `new Resizer()` take these. An option wins over the config.

| Option | Default | Meaning |
|---|---|---|
| `profiles` | | See [Profiles](#profiles) |
| `name` | `'default'` | One per Resizer; elsewhere call `getResizer(name)`. Stored with every preview: do not change it later |
| `pipelines` | `{ default: {} }` | See **Pipelines** in the [Config reference](#config-reference) |
| `hooks` | | See [Hooks](#hooks) |
| `storage`, `media`, `locks` | from the config | Your own [drivers](#drivers) |
| `tasks` | from the config | Your own task queue. `false`: inline only; for `new Resizer()` leave it out |
| `drivers` | | Your drivers [by name](#drivers-by-name). Not for `new Resizer()` |
| `decoders` | | More [input formats](./docs/render.md#a-decoder-of-your-own) |
| `queueName` | `'default'` | The queue of this Resizer's tasks |
| `coordination` | | See [Coordination](#coordination) |
| `cleanup` | `false` | See [Deleting files](#deleting-files) |
| `logger` | `console`, or the framework's | |
| `config` | | The config in code. For `new Resizer()` only the image settings; for `createResizer()` it is the first argument |
| `configName` | `'resize'` | `FrameworkResizer` only: the config file to read |

Pass the same `pipelines` and `decoders` in every process, the API and the worker. `new Resizer()` has no config sections: it needs `storage` and `media`, each an object or a function that builds it on first use.

## Config reference

The image settings. All are optional. An unknown key is refused, except inside `encode.formats`.

| Key | Default | Meaning |
|---|---|---|
| `upload.maxBytes` | `26214400` (25 MiB) | Largest upload. `limits.sourceBytes` applies too |
| `upload.formats` | `['jpeg', 'png', 'webp', 'avif', 'gif']` | Accepted input formats. Add `'svg'` to accept [SVG](#stored-originals-svg-and-namespace) |
| `upload.verify` | `'decode'` | Decode the first frame before the file is stored. It finds most damaged files at upload. The API process pays for it: a 12-megapixel JPEG takes about 20 ms, an AVIF about 300 ms and 300 MB of memory. `'none'` reads only the header |
| `animated` | `false` | `true`: WebP and GIF previews keep their frames, on pipelines without steps |
| `encode.formats` | see below | Sharp's options per output format. Setting it replaces the whole map |
| `encode.sharpen` | `{ cover: true, inside: false }` | Sharpen after a resize, per profile mode. `false`: never |
| `encode.flatten` | `{ formats: ['jpeg'], background: '#ffffff' }` | Formats without transparency, and the colour behind them |
| `limits.inputPixels` | `268402689` | Sharp's own pixel limit |
| `limits.sourcePixels` | `50000000` | Pixels of one source frame. It also limits all decoded frames together |
| `limits.sourceBytes` | `268435456` (256 MiB) | Largest original to load into memory |
| `limits.resultDimension` | `5000` | Longest side of a preview |
| `limits.animationFrames` | `64` | Frames kept of an animation |
| `limits.previewMemoryBytes` | not set | Refuse a preview that needs more memory for raw pixels, see [Memory](./docs/render.md#memory) |
| `limits.processingTimeoutSeconds` | `30`, at most `3600` | Time for one decode, resize or encode. An AVIF encode is not interrupted |
| `limits.failOn` | `'error'` | How strict decoding is: `'none'`, `'truncated'`, `'error'` or `'warning'` (strictest) |
| `concurrency` | `4` | Previews made in parallel per task. Keep `concurrency` × `worker.sharpConcurrency` near the number of CPU cores |
| `cleanup` | `false` | Record replaced preview files for deletion, see [Deleting files](#deleting-files) |
| `cleanupRetentionMs` | `86400000` (24 h) | With `cleanup: true`: how long a replaced file stays. `0` or more |

The default `encode.formats`:

```ts
{
  jpeg: { quality: 88, mozjpeg: true, chromaSubsampling: '4:2:0' },
  webp: { quality: 82, effort: 4 },
  avif: { quality: 64, effort: 4 },
}
```

Lists and `encode.formats` replace the default; other keys merge with it. To write PNG add `png: {}`. `heif` and `heic` need a compression, such as `{ compression: 'av1' }`. All defaults are the default export of `…/config/resize.js`.

A change of a profile, of `encode` or of a pipeline's `version` makes the affected previews again on the next request.

**Pipelines** change the pixels, for example to add a watermark. Register them in code:

```ts
import sharp from 'sharp';
import { rasterToSharp, sharpToRaster, type VariantStep } from '@adaptivestone/framework-module-resize/pipeline.js';

const watermark: VariantStep = async (raster) => {
  const { width, height } = raster.info;
  const input = await sharp('assets/logo.png')
    .resize(Math.ceil(width / 4), Math.ceil(height / 4), { fit: 'inside', withoutEnlargement: true })
    .toBuffer();
  return sharpToRaster(rasterToSharp(raster).composite([{ input, gravity: 'southeast' }]));
};

export const pipelines = { listing: { version: '1', steps: [watermark] } };
// profiles: { photo: { mode: 'inside', width: 1200, pipeline: 'listing' } }
```

| Pipeline key | Meaning |
|---|---|
| `steps` | Run for each preview, after the resize and before the encode. Second argument: `{ variant, media, source, signal }` |
| `beforeSteps` | Run once per task on the decoded image, before any resize. Second argument: `{ media, source, scale, signal }` |
| `version` | A string. Change it when the output of a step changes, and the previews are made again |
| `serveStale` | `false`: never serve an old preview of this pipeline. Set it when a step hides something |

- A step gets and returns a `Raster`: `{ data, info }`, one frame of 8-bit sRGB pixels. Use `rasterToSharp()` and `sharpToRaster()`, never `sharp(raster.data)`.
- Put a watermark in `steps`: in `beforeSteps` it shrinks with the picture. Fit it on both sides, because Sharp refuses an overlay larger than the preview.
- In a `beforeStep` multiply source coordinates by `scale`: an SVG can be decoded larger than its own size.
- For grey use `modulate({ saturation: 0 })`. `greyscale()` loses transparency, and `toColourspace('b-w')` stays in colour. Metadata calls do nothing.
- A `rasterToSharp()` chain in `steps` stops after `limits.processingTimeoutSeconds`, or after its own `.timeout({ seconds })`. Nothing limits a `beforeStep` or other code, and slow Sharp work there delays other tasks.
- `signal` aborts when the worker stops. It is absent inline. `media` is read-only.
- On a pipeline with steps the preview of an animation is its first frame.
- The largest profile of a pipeline sets the decode size for all its profiles. Give a very large profile its own pipeline when small previews must stay cheap. See [Rendering](./docs/render.md).

### Framework config files

`src/config/resize.ts` holds the image settings and these keys:

| Key | Meaning |
|---|---|
| `mediaModelName` | Required. The name of your media model |
| `storage` | Required unless the code passes `storage`. `driver: 'local'` or `'s3'`, with the options of [`LocalFsStorage`](#localfsstorage) or [`S3Storage`](#s3storage) |
| `queue` | The queue of this Resizer, or `false` for inline only. Default: `'default'` when `queues` has entries, else inline only |
| `queues` | All queues by name, see below |
| `worker` | See below |
| `coordination` | See [Coordination](#coordination) |

`src/config/resize.<NODE_ENV>.ts` overrides it per environment. Write only the changed keys, with `satisfies Partial<FrameworkResizeConfig>`, or `PartialFrameworkResizeConfig` when you leave out nested keys.

The two files are merged key by key. So a file that changes `storage.driver` to `'s3'` keeps the local `publicBaseUrl`: set `publicBaseUrl` there too, or previews get the local URL.

A second Resizer reads its own file: `new FrameworkResizer({ name: 'listings', configName: 'resizeListings' })`. `queues`, `worker` and `coordination` are for the whole process and are allowed only in `src/config/resize.ts`.

An unknown key inside `storage` or a `queues` entry is ignored, so check the spelling there.

An entry of `queues`:

| Key | Default | Meaning |
|---|---|---|
| `driver` | required | `'database'`: the `ResizeTask` model, for media whose `_id` is an ObjectId. `'sqs'`: an SQS queue |
| `queueUrl` | required for SQS | Each entry needs its own SQS queue: a standard one, not FIFO |
| `deadLetterQueueUrl` | | SQS. Without it a dead task is logged and deleted |
| `waitTimeSeconds` | `10` | SQS long poll, 0 to 20 |
| `region`, `endpoint` | from AWS | SQS |
| `leaseMs` | `60000` | How long a worker owns a task without renewing it. The task of a crashed worker waits this long. Use at least twice your slowest encode |
| `retryBackoffMs` | `{ base: 5000, max: 300000 }` | Wait before a retry. It doubles each time |
| `maxAttempts` | `5` | Deliveries before a task is dead |
| `idlePollMs` | `1000` | Pause after an empty poll |
| `taskTimeoutMs` | `600000` | A longer task fails |
| `operationTimeoutMs` | `30000` | Longest wait of a worker for one queue call. Keep it above the SQS long poll |
| `enqueueTimeoutMs` | `250` | Longest wait of a request for the queue. Raise it for SQS in a distant region |

Times are at most `2147483647` ms. On SQS `leaseMs` and `retryBackoffMs.max` are at most `43200000` (12 h).

`worker` (all optional, read by `npm run cli ResizeWorker`):

| Key | Default | Meaning |
|---|---|---|
| `sharpConcurrency` | `1` | Threads per Sharp operation |
| `sharpCache` | `false` | Sharp's cache |
| `stopGraceMs` | not set | 0 to `2147483647`. See [Stopping a worker](#stopping-a-worker) |

### Coordination

Two requests for the same preview should make one task. In MongoDB each media, pipeline and queue has one active task, and new previews join it. On SQS a lock holds back an identical request; different requests can overlap. See [Queue delivery](./docs/queue.md).

| Key of `coordination` | Default | Meaning |
|---|---|---|
| `gateTtlMs` | `600000` | SQS: how long the lock lasts while the task waits. Raise it when tasks wait longer |
| `cooldownMs` | `600000` | After a task is dead, no new task for the same media, pipeline and queue for this long. On SQS: for the same request |

Both are integers of 1 or more.

## Error codes

Every error extends `ResizeError` and has `code`, `retryable` and often `cause`. Test with `ResizeError.isResizeError(err)`. The classes are in `…/errors.js`.

`retryable: false` means that the same input fails again: a worker does not retry such a task. A dash means that the value does not matter: fix the setup, or read `retryable` in the `ensure()` report. The worker command prints the message of a start error, not its code, so search for the words.

| Code | `retryable` | Cause → fix |
|---|---|---|
| `RESIZE_ADOPT_MAX_BYTES_INVALID` | `false` | `adoptOriginal({ maxBytes })` is not a positive integer → fix it or leave it out |
| `RESIZE_APP_NOT_INITIALIZED` | — | A `FrameworkResizer` was used before the `Server` was constructed → construct the `Server` first. In tests call `setAppInstance` from `@adaptivestone/framework/helpers/appInstance.js` |
| `RESIZE_CONFIG` | `false` | A `ResizeConfigError` without its own code, from your code or a custom driver → read the message |
| `RESIZE_CONFIG_COORDINATION_INVALID` | — | A `coordination` value is not an integer of 1 or more → fix the key in the message |
| `RESIZE_CONFIG_FORMATS_INVALID` | — | `missing encode.formats entry`: a profile uses a format without an entry → add it. Write `jpeg`, not `jpg` |
| `RESIZE_CONFIG_INVALID` | `false` | A key of the config or of a profile is unknown, in the wrong file or has a wrong value → fix the part in the message |
| `RESIZE_CONFIG_MEDIA_MODEL_MISSING` | — | ``resize config: `mediaModelName` is required`` → set it in the config file in the message |
| `RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN` | — | No model has the name in `mediaModelName` → fix the name |
| `RESIZE_CONFIG_QUEUE_INVALID` | — | A timing value of a queue is out of range → see `queues` in the [Config reference](#config-reference) |
| `RESIZE_CONFIG_QUEUE_LEASE_INVALID` | — | See `RESIZE_CONFIG_QUEUE_INVALID`. |
| `RESIZE_CONFIG_QUEUE_UNKNOWN` | — | The Resizer's queue name is not in `queues` → add the entry, fix the name, or set `queue: false` |
| `RESIZE_CONFIG_STORAGE_MISSING` | — | The config has no `storage` → add it, or pass `storage` in code |
| `RESIZE_CONFIG_UPLOAD_FORMATS_INVALID` | — | See `RESIZE_CONFIG_UPLOAD_INVALID`. |
| `RESIZE_CONFIG_UPLOAD_INVALID` | — | `upload.maxBytes` is not a positive integer, or `upload.formats` is not a list of format ids → fix that key |
| `RESIZE_CONFIG_UPLOAD_MAX_BYTES_INVALID` | — | See `RESIZE_CONFIG_UPLOAD_INVALID`. |
| `RESIZE_DECODER_INVALID` | `true` | An entry of `decoders` is not a decoder, or it returned a wrong result → fix the decoder |
| `RESIZE_DECODER_MISSING` | `true` | No decoder in this process reads the stored format → pass the same `decoders` in the API and the worker, or fix `original.format` |
| `RESIZE_DRIVER_CONFLICT` | — | Two `FrameworkResizer`s pass different `drivers.queue` → pass the same object to each |
| `RESIZE_DRIVER_INVALID` | — | A driver in `drivers` has no `fromConfig`, or the part it built lacks a required method → fix the driver in the message |
| `RESIZE_DUPLICATE_RESIZER` | — | `a Resizer named '…' already exists` → construct each name once and use `getResizer(name)` elsewhere. In a test runner see [Tests that evaluate `src/resizer.ts` twice](#tests-that-evaluate-srcresizerts-twice) |
| `RESIZE_ENGINE_FORMAT_UNSUPPORTED` | — | The engine cannot write a format of a profile → use another format |
| `RESIZE_ENGINE_INVALID` | `true` | The image engine is incomplete or returned a wrong result → fix the engine |
| `RESIZE_ENQUEUE_LOCK_CONTENDED` | — | SQS: the same request is queued, running or cooling down → nothing to do, read again later |
| `RESIZE_ENQUEUE_LOCK_FAILED` | — | The lock store failed, or the Resizer has none (`retryable: false`) → check the database, or pass `locks` |
| `RESIZE_ENQUEUE_NO_QUEUE` | — | The Resizer has no queue → set `queues`, or use `{ mode: 'inline' }` |
| `RESIZE_ENQUEUE_QUEUE_FAILED` | — | The queue failed, was too slow (`enqueueTimeoutMs`) or could not be built → read the logged cause. The task may still exist |
| `RESIZE_ENQUEUE_UNCONFIRMED` | — | The queue did not confirm the task → read the logged cause, then call again |
| `RESIZE_ERROR` | `true` | A `ResizeError` without its own code, from your code or a custom driver → read the message |
| `RESIZE_FS_HINT_CONFLICT` | `false` | `LocalFsStorage.upload()` got `namespace` and `parentRef` → pass one |
| `RESIZE_FS_PATH_TRAVERSAL` | `false` | A local path leaves the storage directory → fix the `storageRef` |
| `RESIZE_FS_PRIVATE_ROOT_PUBLIC` | — | `privateRootDir` is `rootDir` or inside it, so originals would be public → move it out |
| `RESIZE_FS_PRIVATE_URL` | `false` | `publicUrl()` got a private ref → pass a preview's ref |
| `RESIZE_FS_REF_INVALID` | `false` | A local `storageRef` is not `{ path, visibility }` → fix the ref |
| `RESIZE_FS_VISIBILITY_INVALID` | `false` | `visibility` is not `'public'` or `'private'` → pass one of them |
| `RESIZE_GENERATE_FAILED` | `true` | Rendering failed without a more exact code → read `cause` |
| `RESIZE_LOCKS_REQUIRED` | — | The queue is SQS, or another one without its own gate, and the Resizer has no `locks` → pass a lock store |
| `RESIZE_MEDIA` | `true` | A `ResizeMediaError` without its own code → read the message |
| `RESIZE_MEDIA_CLEANUP_INVALID` | `false` | `deleteMedia()` got a document with a broken `resizeCleanup`; nothing was deleted → pass the full document |
| `RESIZE_MEDIA_COMMIT_MISSING` | — | The media store lacks a required method; `revoke()` and `drainCleanup()` need `pendingCleanup` and `acknowledgeCleanup` too → add it, see [Storage](./docs/storage.md) |
| `RESIZE_MEDIA_COMMIT_RESULT_INVALID` | `false` | A custom media store returned a wrong `commit()` result → return every stored and removed row |
| `RESIZE_MEDIA_NO_ID` | `false` | The media has no `id` and no `_id` → pass a stored document |
| `RESIZE_MEDIA_REQUIRED` | — | `new Resizer()` has no `media`, or `createResizer()` no `database` → pass it |
| `RESIZE_MEDIA_REVISION_MISSING` | `false` | `original.sourceRevision` is missing → save the whole object from `uploadOriginal()` |
| `RESIZE_MEDIA_ROW_NOT_KEPT` | `true` | `MongoMediaStore.commit()` was called with a row without `identity`, or without the observed previews → pass on the arguments unchanged if you wrap the store |
| `RESIZE_MEDIA_STILL_EXISTS` | `true` | `deleteMedia()` found the document in the database; nothing was deleted → delete the document first |
| `RESIZE_METRICS_INVALID` | — | `metrics` lacks `count()` or `timing()`, or `summaryIntervalMs` is not a positive integer → fix the option |
| `RESIZE_MONGO_INDEX_MISSING` | — | The `ResizeTask` collection lacks its unique index `{ resizer: 1, fileId: 1, pipeline: 1, queue: 1 }` with `partialFilterExpression: { active: true }` → run `ResizeTask.createIndexes()` in a migration |
| `RESIZE_MONGO_LOCK_MODEL_OUTDATED` | — | The lock model has no `owner` field → add `owner: { type: String }` |
| `RESIZE_MONGO_MEDIA_MODEL_OUTDATED` | — | The media schema lacks fields → spread `resizeMediaSchemaFragment`. A hand-written schema needs all the [media fields](./docs/storage.md#media-fields) |
| `RESIZE_MONGO_MODEL_MISSING` | — | The `ResizeTask`, lock or media model is not registered → scaffold `src/models/ResizeTask.ts`, or register the model |
| `RESIZE_MONGO_MODEL_OUTDATED` | — | The task model lacks fields → make it extend `ResizeTaskModel` |
| `RESIZE_MONGO_MODEL_REQUIRED` | — | A Mongo driver needs exactly one of `model` and `getModel` → pass one |
| `RESIZE_MONGO_NOT_CONNECTED` | — | The database connection is closed or did not open → call `verify()` after it opens |
| `RESIZE_NAME_INVALID` | — | `name` is not a non-empty string → fix it or leave it out |
| `RESIZE_NOT_READY` | — | A synchronous call (`read`, `url`, `resizer.storage`) came before the Resizer was ready → `await resizer.verify()` at boot |
| `RESIZE_NO_ORIGINAL` | `false` | The document has no original → upload it first |
| `RESIZE_NO_RESIZER` | `true` | No Resizer of that name in this process → import `src/resizer.ts`. For the worker, delete `src/commands/ResizeWorker.ts` and scaffold it again |
| `RESIZE_ORIGINAL_BODY_INVALID` | `false` | `body` is not a `Buffer` or `Uint8Array` → pass the bytes |
| `RESIZE_ORIGINAL_DAMAGED` | `false` | The image is cut or corrupt → ask for the file again |
| `RESIZE_ORIGINAL_DOWNLOAD_FAILED` | `true` | `adoptOriginal()` could not download the object → read `cause`, then retry |
| `RESIZE_ORIGINAL_EMPTY` | `false` | The file has no bytes → refuse it |
| `RESIZE_ORIGINAL_FORMAT_DISABLED` | `false` | The format is not in `upload.formats` or `accept.formats` → allow it, or refuse the file |
| `RESIZE_ORIGINAL_FORMAT_UNSUPPORTED` | `false` | No decoder reads the file → refuse it, or add a decoder |
| `RESIZE_ORIGINAL_INSPECT_FAILED` | `true` | The file could not be read, and it is not clear that it is damaged (a timeout, for example) → retry once, then refuse it |
| `RESIZE_ORIGINAL_INVALID` | `false` | The file is not a valid image → refuse it |
| `RESIZE_ORIGINAL_METADATA_MISSING` | `false` | The image has no width or height → refuse it |
| `RESIZE_ORIGINAL_PUBLIC_REFUSED` | `false` | A public original in a format of your own decoder → make it private, or set `publicOriginals` on the decoder |
| `RESIZE_ORIGINAL_STORAGE_REF_INVALID` | `true` | The storage driver returned no ref → fix `upload()`. From `adoptOriginal()` it is `false`: `storageRef` is missing or not plain data → pass a plain object |
| `RESIZE_ORIGINAL_SVG_PUBLIC` | `false` | A public SVG → use `visibility: 'private'` |
| `RESIZE_ORIGINAL_TOO_LARGE` | `false` | The file is over `maxBytes`, `upload.maxBytes` or `limits.sourceBytes` → refuse it, or raise the limit in the message |
| `RESIZE_ORIGINAL_TOO_MANY_PIXELS` | `false` | The image is over `limits.sourcePixels` or `limits.inputPixels` → refuse it, or raise the limit |
| `RESIZE_ORIGINAL_TOO_SMALL` | `false` | The image is under `accept.minWidth` or `accept.minHeight` → refuse it |
| `RESIZE_ORIGINAL_UPLOAD_FAILED` | `true` | The storage refused or failed the upload → read `cause.code`. It is `false` when the cause is `false` |
| `RESIZE_ORIGINAL_VERIFY_FAILED` | `true` | The decode check failed, and it is not clear that the file is damaged → retry once, then refuse it |
| `RESIZE_ORIGINAL_VISIBILITY_INVALID` | `false` | `visibility` is not `'public'` or `'private'` → pass one of them |
| `RESIZE_PEER_MISSING` | `true` | An optional package is not installed → install the one in the message, see [Install](#install) |
| `RESIZE_PIPELINE_STEP_INVALID` | `true` | A step did not return a one-frame `Raster` → return `sharpToRaster(…)` |
| `RESIZE_PIPELINE_UNKNOWN` | `true` | A task names a pipeline that this worker does not have → register it, and deploy workers before the API |
| `RESIZE_PREVIEW_STORAGE_REF_INVALID` | `true` | A custom storage returned no ref for a preview → fix `upload()` |
| `RESIZE_QUEUE_INVALID` | — | A queue name is empty or not a string → fix `queueName` or `runWorker({ queue })` |
| `RESIZE_QUEUE_NOT_SERVED` | — | No task queue in this process serves that queue name → define it in `queues`, or install its SDK |
| `RESIZE_QUEUE_ROUTES_INVALID` | — | A route of `RoutingTaskQueue` is not a task queue or a function → fix the route in the message |
| `RESIZE_QUEUE_SHARED_RESIZER_UNLISTED` | — | A Resizer that is not in `resizers` uses the same SQS queue as this worker → list it, or give it its own queue |
| `RESIZE_QUEUE_TIMEOUT` | `true` | A queue call took too long, and its result is unknown → check the queue's latency and the timeouts |
| `RESIZE_S3_BUCKET_NOT_ALLOWED` | `false` | The bucket of a ref is not `bucketPublic` or `bucketPrivate` → copy the object into one of them |
| `RESIZE_S3_EMPTY_BODY` | `true` | S3 answered without a body → check the object and the endpoint |
| `RESIZE_S3_HINT_CONFLICT` | `false` | `S3Storage.upload()` got `namespace` and `parentRef` → pass one |
| `RESIZE_S3_KEY_TOO_LONG` | `false` | The key is over 1024 bytes → shorten `namespace` |
| `RESIZE_S3_PRIVATE_BUCKET_REQUIRED` | `false` | A private upload without a separate `bucketPrivate` → set one |
| `RESIZE_S3_PRIVATE_ORIGINAL_PUBLIC_URL` | `false` | `publicUrl()` got a private object → use `signedUrl()` |
| `RESIZE_S3_REF_INVALID` | `false` | An S3 `storageRef` is not `{ bucket, key }` → fix the ref |
| `RESIZE_S3_VISIBILITY_INVALID` | `false` | `visibility` is not `'public'` or `'private'` → pass one of them |
| `RESIZE_SECURITY` | `false` | A `ResizeSecurityError` without its own code → read the message |
| `RESIZE_SETUP` | `true` | A `ResizeSetupError` without its own code, such as `ensure()` without an id → read the message |
| `RESIZE_SIZE_INVALID` | `false` | An unknown profile name, or a task whose profile has other settings in this worker → fix the name, or deploy the same profiles everywhere |
| `RESIZE_SOURCE_DAMAGED` | `false` | The stored original is cut or corrupt → replace it |
| `RESIZE_SOURCE_DECODE_FAILED` | `true` | The original could not be decoded, and it is not clear that it is damaged → read `cause`; replace the original if it keeps failing |
| `RESIZE_SOURCE_FORMAT_UNSUPPORTED` | `false` | No decoder reads the stored original → add a decoder, or replace it |
| `RESIZE_SOURCE_METADATA_MISSING` | `false` | The stored original has no width or height → replace it |
| `RESIZE_SOURCE_TOO_LARGE` | `false` | The original, or a preview of it, is over a limit → raise the limit in the message, or replace the original |
| `RESIZE_SQS_QUEUE_UNKNOWN` | — | `SqsTaskQueue` has no URL for that queue name → add it to `queues` |
| `RESIZE_SQS_QUEUE_URL_REQUIRED` | — | `new SqsTaskQueue()` has no `queueUrl` and no `queues` → pass one |
| `RESIZE_STORAGE` | `true` | A `ResizeStorageError` without its own code → read the message |
| `RESIZE_STORAGE_DELETE_MISSING` | `false` | `deleteMedia()`, `drainCleanup()` or `revoke()` with a storage without `delete()` → implement it |
| `RESIZE_STORAGE_DOWNLOAD_INVALID` | `true` | A custom `download()` did not return bytes → return a `Buffer` or `Uint8Array` |
| `RESIZE_STORAGE_KEY_INVALID` | `false` | The storage refuses such a key → copy the object to a simple key |
| `RESIZE_STORAGE_NAMESPACE_INVALID` | `false` | `namespace` has a character or a part that is not allowed → use letters, digits, `_`, `-`, `.`, and `/` between parts |
| `RESIZE_STORAGE_NOT_FOUND` | `true` | The original's file does not exist → restore it, or delete the media |
| `RESIZE_STORAGE_REQUIRED` | — | `new Resizer()` has no `storage` → pass a storage driver |
| `RESIZE_SVG_DIMENSIONS_UNSUPPORTED` | `false` | The SVG is too long and thin to draw, such as 1×100000 → give it a usable size |
| `RESIZE_SVG_PUBLIC_PREVIEW` | `true` | The image engine returned SVG, HTML or XML as a preview → fix the engine |
| `RESIZE_SVG_RENDER_FAILED` | `true` | The process that draws the SVG crashed or was stopped → check its memory and the SVG |
| `RESIZE_SVG_RENDER_TIMEOUT` | `false` | The SVG took longer than `limits.processingTimeoutSeconds` → raise the limit, or replace the SVG |
| `RESIZE_SVG_RENDER_UNAVAILABLE` | `true` | The process that draws SVG cannot start → allow child processes. In a bundle keep `svgRasterChild.js` next to `svgRaster.js` |
| `RESIZE_TASK_IN_FLIGHT` | — | A dead task of this media, pipeline and queue is cooling down → fix its cause, wait for `coordination.cooldownMs`, call again |
| `RESIZE_TASK_MAX_ATTEMPTS` | `false` | The worker crashed or was killed on every attempt → check its memory and logs |
| `RESIZE_TASK_TIMEOUT` | `true` | A task ran longer than `taskTimeoutMs` → raise it, or make slow steps faster |
| `RESIZE_UPLOAD_ACCEPT_INVALID` | `false` | `accept` has an unknown key, or allows more than the config → only narrow the `upload` settings |
| `RESIZE_WORKER_INCOMPLETE` | `true` | Some previews of a task failed; the others are stored → read `cause` |

### Symptoms without a code

| Symptom | Cause → fix |
|---|---|
| previews never appear | No worker runs → start one |
| tasks stay `pending` on one queue | No worker serves that queue → `npm run cli ResizeWorker -- --queue=<name>` |
| `resize worker: no Resizer has a task queue` | There are no `queues`, or `queue` is `false` → set them, or run no worker |
| `resize worker: task … is dead` | The line has the code and the cause → fix it. New tasks for that media wait for `coordination.cooldownMs`, 10 minutes by default |
| a preview stays missing for 10 minutes after a failure | The same cooldown |
| `unavailable` with reason `projection` | The query left out a field, or `original.sourceRevision` was not saved → select `resizeMediaPaths` |
| `unavailable` with reason `no-original` after an upload | `original` was not saved, or the schema drops it → spread `resizeMediaSchemaFragment` and run `verify()` |
| previews are made again and again | Two processes have different profiles, pipelines or `encode` settings → deploy one version everywhere |
| a preview URL gives 404, but `read()` says `ready` | The file was deleted outside the module → call `invalidate()` for that media, then `ensure()` |
| a deleted preview is still visible | A CDN or browser cached it → purge the CDN |
| `the media store did not record the original's dimensions` | A custom store ignores `backfillDims`, or the schema has no numeric `original.width` and `original.height` → fix it |
| `media … is stored as '…' but its bytes are '…'` | `original.format` is wrong, such as `jpg` → store the decoder's id (`jpeg`) |
| `Input buffer contains unsupported image format` in a step | The step calls `sharp(raster.data)` → use `rasterToSharp(raster)` |
| `timeout: …% complete` | A resize, an encode or a step is over `limits.processingTimeoutSeconds` → raise it, or make the step cheaper |
| `the … observers of task … did not settle` | A hook is too slow → make it faster |
| a `findOneAndUpdate` middleware of your model throws | The module updates with a MongoDB pipeline, which is an array → accept arrays in the middleware |

## Drivers

| Part | Shipped | Write your own |
|---|---|---|
| `storage`: files | `LocalFsStorage`, `S3Storage` | [Storage](./docs/storage.md#a-storage-of-your-own) |
| `media`: your documents | `MongoMediaStore`, `FrameworkMediaStore` | [Media store](./docs/storage.md#a-media-store-of-your-own) |
| `tasks`: the queue | `MongoTaskQueue`, `SqsTaskQueue`, `RoutingTaskQueue` | [Task queue](./docs/queue.md#a-task-queue-of-your-own) |
| `locks`: only for SQS and similar queues | `MongoLockStore`, `FrameworkLockStore` | [Lock store](./docs/queue.md#a-lock-store-of-your-own) |
| `decoders`: input formats | Sharp's formats and SVG | [Decoder](./docs/render.md#a-decoder-of-your-own) |

The contracts are abstract classes in `…/drivers.js`. Extend one, or pass any object of the same shape.

### `LocalFsStorage`

| Option | Default | Meaning |
|---|---|---|
| `rootDir` | required | Public previews. Serve exactly this directory |
| `publicBaseUrl` | required | URL prefix: `'/media'`, or `''` for the site root |
| `privateRootDir` | `rootDir` + `-private` | Private originals. Never inside `rootDir` |

A file never changes after it is written, so serve it with a long cache time. The driver follows no symlinks and has no `signedUrl()`. In development the framework's own server can serve the files:

```ts
// src/bootHttp.ts, passed as new Server({ folders, bootHttp })
import type { BootHttpHook } from '@adaptivestone/framework/server.js';
import express from 'express';

const bootHttp: BootHttpHook = async (app) => {
  app.httpServer?.express.use('/media', express.static('var/media', { dotfiles: 'ignore', index: false }));
};
export default bootHttp;
```

### `S3Storage`

| Option | Default | Meaning |
|---|---|---|
| `bucketPublic` | required | Previews |
| `bucketPrivate` | | Originals. Must differ from `bucketPublic`. Private uploads fail without it |
| `publicBaseUrl` | the bucket's own URL | Your CDN |
| `region`, `endpoint`, `forcePathStyle` | from AWS | For MinIO, R2 and other S3 services. MinIO needs `forcePathStyle: true`. Without `region`, `AWS_REGION` and `publicBaseUrl`, URLs use `us-east-1` |
| `cacheControl` | `'public, max-age=31536000, immutable'` | Header of public objects. `false` sends none |
| `client` | | Your own `S3Client`, in code only |

- Credentials come from the AWS default chain. The role needs `s3:GetObject` and `s3:PutObject`, and `s3:DeleteObject` if you delete files.
- The driver sets no ACL. Make `bucketPublic` readable with a bucket policy or a CDN, and block all public access to `bucketPrivate`.
- It reads and writes only these two buckets.
- The key of an adopted object must not have control characters, a leading `/`, an empty part (`a//b`), or a `.` or `..` part.
- In a bucket with versioning a delete keeps the old version: add a lifecycle rule.

### MongoDB

`FrameworkResizer`, `createResizer()` and `mongoParts()` build the Mongo drivers for you. In code, `MongoMediaStore`, `MongoLockStore` and `MongoTaskQueue` take exactly one of `model` and `getModel`. `MongoTaskQueue` also takes `timing`, `getTiming`, `queues` and `logger`.

- Completed tasks are deleted after 24 hours and dead ones after 30 days, by a TTL index.
- Extend `ResizeTaskModel` for the task model. Do not copy its schema.

### `SqsTaskQueue`

In a config use a `queues` entry with `driver: 'sqs'`. In code:

```ts
import { SqsTaskQueue } from '@adaptivestone/framework-module-resize/drivers/sqs.js';

const tasks = new SqsTaskQueue({
  queueUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/resize', // the 'default' queue
  queues: { bulk: 'https://sqs.eu-west-1.amazonaws.com/123456789012/resize-bulk' },
  deadLetterQueueUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/resize-dead',
});
```

- Other options: `timing`, `getTiming(queue)`, `waitTimeSeconds`, `region`, `endpoint`, `client` and `logger`.
- The Resizer also needs `locks`. A framework app uses the framework's `Lock` model.
- The module itself sends dead tasks to `deadLetterQueueUrl`. If the queue also has a redrive policy, set its `maxReceiveCount` above `maxAttempts`.
- The API needs `sqs:SendMessage`. The worker needs `sqs:ReceiveMessage`, `sqs:ChangeMessageVisibility` and `sqs:DeleteMessage`, and `sqs:SendMessage` on the dead-letter queue.
- Use a separate SQS queue for each environment and for each group of workers. A worker gives back a task of a Resizer that it does not know, and the task is dead after `maxAttempts` deliveries, which takes only seconds.

### Drivers by name

Register your own driver under a name to select it in a config file:

```ts
import { type DriverContext, ResizeStorage } from '@adaptivestone/framework-module-resize/drivers.js';
import { type FrameworkResizeConfig, FrameworkResizer } from '@adaptivestone/framework-module-resize/framework.js';

class GcsStorage extends ResizeStorage {
  static fromConfig(section: { driver: 'gcs'; bucket: string }, ctx: DriverContext) {
    return new GcsStorage(section.bucket, ctx.logger); // builds its client, does not connect
  }
  // constructor, upload, download, publicUrl
}

export const resizer = new FrameworkResizer({ drivers: { storage: { gcs: GcsStorage } } });

// src/config/resize.ts
export default {
  mediaModelName: 'File',
  storage: { driver: 'gcs', bucket: 'media' },
} satisfies FrameworkResizeConfig<{ storage: { gcs: typeof GcsStorage } }>;
```

- The kinds are `storage`, `queue` and, for `createResizer()` only, `database`. A driver is a class or an object with `fromConfig(section, context)`. One under a built-in name replaces the built-in driver.
- `context` has `logger` and `where`, the name of the config for your messages. `fromConfig` must not wait for the network. Check the connection in the part's `verify()`.
- A database driver returns `{ media, locks?, taskQueue? }`. For a queue driver see [A queue driver by name](./docs/queue.md#a-queue-driver-by-name).
- Every `FrameworkResizer` in a process must pass the same `drivers.queue`.

### Deleting files

The module never deletes an original by itself. These calls remove previews:

| Call | What it does |
|---|---|
| `deleteMedia({ media, originals? })` | Deletes the preview files of a document that you already deleted. With `originals: 'delete'` also the original |
| `invalidate({ mediaId, pipeline? })` | Removes the preview rows, so the previews are made again. Returns the refs of their files |
| `revoke({ mediaId, pipeline? })` | Removes the rows and deletes the files at once, for a leak or a legal request. Purge the CDN after it |
| `drainCleanup({ mediaId, now?, limit? })` | Deletes the recorded files that are due, at most `limit` (100) |

**With `cleanup: false`, the default,** nothing is recorded. The files of replaced previews stay in the storage, and so do new files that the module could not record because the media changed. `invalidate()` returns the refs that it removed: delete them with `resizer.storage.delete?.(ref)`. `revoke()` deletes only the files of the rows that exist now, not of rows replaced earlier.

**With `cleanup: true`** the module adds every removed file to the document's `resizeCleanup` list. The file is due after `cleanupRetentionMs` (24 hours), so cached pages still work until then. No timer runs: call `drainCleanup()` from your own scheduled job.

```ts
const due = await File.find({ 'resizeCleanup.notBefore': { $lte: new Date() } }).select('_id');
for (const { id } of due) {
  const { failed } = await resizer.drainCleanup({ mediaId: id });
  if (failed.length > 0) console.warn(id, failed); // they stay in the list for the next run
}
```

With `cleanupRetentionMs: 0` the files are deleted right after the write.

Keep `cleanup: false`, and call neither `deleteMedia()` nor `revoke()`, when two documents or two databases can name the same preview file, such as a staging copy of the production database.

A crash can leave a file that no document names. To remove such files, list the objects first, then read the documents, and delete only objects older than a day and older than twice `taskTimeoutMs`.

### Changing what a pipeline removes

When a pipeline hides something, such as a face or a number plate, and you change it:

1. Set `serveStale: false` and a new `version` on the pipeline. Deploy it to the workers, then to the API.
2. For each media call `await resizer.revoke({ mediaId, pipeline })`, then `await resizer.ensure(mediaId, names)`.
3. Purge the CDN.

With `cleanup: false` the files of previews replaced before step 2 are not deleted. Remove them as files that no document names, see [Deleting files](#deleting-files).

## Operations

**Logs.** A worker starts with `resize worker started: queues 'default'; Resizers 'default'`. A failed attempt is a `warn` line with the attempt, the code and the cause. A dead task is an `error` line, `resize worker: task … is dead (…)`: set an alert on it.

**Task states.** `pending` → `processing` → `completed` or `dead`. A failed task is tried again after `retryBackoffMs`, up to `maxAttempts` deliveries. An error with `retryable: false` makes it dead at once. When one preview of a task fails, the others are stored, and only the missing one is tried again. A task can run twice; the result is the same.

**Retrying a dead task.** Fix the cause, wait for `coordination.cooldownMs`, then call `ensure(id, names, { mode: 'queue' })`. The next `readAndQueue()` of that media does it too.

**Memory.** A 50-megapixel source on a pipeline with `beforeSteps` needs about 400 MB, plus the encoder; AVIF needs the most. A worker runs one task at a time for each queue it serves, so add this up. To need less, lower `limits.sourcePixels` or `concurrency`, or set `limits.previewMemoryBytes`. See [Memory](./docs/render.md#memory).

**Deleting a media.** Delete the document first, then its files. `findOneAndDelete()` returns the last stored state:

```ts
const deleted = await File.findOneAndDelete({ _id: id });
if (deleted) {
  const { failed } = await resizer.deleteMedia({ media: deleted, originals: 'delete' });
}
```

In a transaction call `deleteMedia()` after the commit. With several Resizers call it on each one that made previews of the media.

### Checking a host precondition at worker start

The worker runs `verify()` before it takes a task. To check something of your own, such as a logo file, extend the command:

```ts
// src/commands/ResizeWorker.ts
import { access } from 'node:fs/promises';
import '../resizer.ts'; // keep this import
import { ResizeWorker } from '@adaptivestone/framework-module-resize/framework.js';

export default class HostResizeWorker extends ResizeWorker {
  async run(): Promise<boolean> {
    await access('assets/logo.png'); // throws when it is missing, and no task is taken
    return super.run();
  }
}
```

### Stopping a worker

On `SIGTERM` or `SIGINT` the worker takes no new task. It finishes and stores the previews it is making, and gives the rest of the task back to the queue. An idle SQS worker stops when its long poll ends, after `waitTimeSeconds` at most.

`worker.stopGraceMs` limits this time. After it the worker leaves the running task: that counts as an attempt, and the task waits until its lease ends (`leaseMs`). `SIGKILL` has the same cost and can leave files that no document names.

Give the container a stop timeout of at least `stopGraceMs` + 10 s. Without `stopGraceMs` that is `taskTimeoutMs` + 40 s: 10 min 40 s by default.

### Waiting for a task in tests and monitors

`accepted` means queued, not done. Poll the document:

```ts
import { setTimeout as sleep } from 'node:timers/promises';

const isReady = async () =>
  resizer.read(await File.findById(id).orFail(), 'card').every((row) => row.status === 'ready');
while (!(await isReady())) await sleep(200); // add a deadline
```

In most tests `ensure(id, names, { mode: 'inline' })` is simpler: it needs no worker. `resetResizerForTests()` from `…/testing.js` clears the names between tests.

### Tests that evaluate `src/resizer.ts` twice

Some test runners evaluate a file twice in one process, and the second construction throws `RESIZE_DUPLICATE_RESIZER`. Reuse the first Resizer:

```ts
// src/resizer.ts
import { getResizer, ResizeError } from '@adaptivestone/framework-module-resize';
import { FrameworkResizer } from '@adaptivestone/framework-module-resize/framework.js';

function constructOnce() {
  try {
    return getResizer();
  } catch (err) {
    if (!ResizeError.isResizeError(err) || err.code !== 'RESIZE_NO_RESIZER') throw err;
    return new FrameworkResizer({ profiles: { thumb: { mode: 'inside', width: 320 } } });
  }
}

export const resizer = constructOnce();
```

## Metrics

Each Resizer logs one `info` line per minute in which something happened, and one line per task attempt and per failed preview:

```text
resize: Resizer 'default' over 60 s: reads 1200 (ready 1150, suppressed 38, failed 12), uploads 25 (31457280 bytes), variants 75 (5242880 bytes), claims 12 (average wait 840 ms)
```

`suppressed` reads had a missing or stale preview, `failed` reads an unavailable one. To turn the lines off pass `metrics: new NoopMetrics()`. To change them pass `metrics: new LogMetrics(logger, { summaryIntervalMs: 300000, debug: true })`. Both classes are in `…/drivers.js`. A short script can call `await resizer.metrics.flush?.()` before it ends.

### Your own metrics sink

To feed Prometheus or StatsD, pass as `metrics` an object with these methods:

```ts
import type { ResizeMetrics } from '@adaptivestone/framework-module-resize/drivers.js';

export const metrics: ResizeMetrics = {
  count(name, value, labels, context) {}, // add `value` to a counter
  timing(name, ms, labels, context) {}, // record a duration
  async flush() {}, // optional; a stopping worker waits for it, at most 5 s
};
```

`labels` have few different values, so a metrics backend can group by them. Every call has the label `resizer`. `context` has ids: use it only in logs. The module does not wait for `count()` and `timing()`, and an error in them breaks nothing.

| Event | Kind | Labels |
|---|---|---|
| `resize.read` | count | `outcome`: `ready`, `suppressed`, `failed` |
| `resize.upload` | timing | `outcome`: `stored`, `rejected`; `format`, `code` |
| `resize.upload.bytes` | count | `format` |
| `resize.adopt` | timing | `outcome`: `adopted`, `rejected`; `format`, `code` |
| `resize.variant` | timing | `outcome`: `stored`, `failed`; `pipeline`, `format`, `mode`, `code` |
| `resize.variant.bytes` | count | `pipeline`, `format` |
| `resize.task` | timing | `outcome`: `completed`, `failed`, `dead`; `queue`, `pipeline`, `code` |
| `resize.claim` | timing: how long the worker waited for a task | `queue` |

## Package exports

Most apps need only the main entry and `…/framework.js`.

| Import | Purpose and public names |
|---|---|
| `@adaptivestone/framework-module-resize` | Application API<br>`ResizeError`, `Resizer`, `createResizer`, `getResizer`, `hasOriginal`, `runWorker`, `CreateResizerOptions`, `ResizerConfig`, `ResizerOptions`, `RunWorkerOptions`, `AdoptOriginalOpts`, `EnsureOptions`, `InvalidateOpts`, `MediaInput`, `Original`, `Preview`, `PreviewReport`, `ProfileCatalog`, `ProfileRead`, `ProfileResult`, `ResizeConfigInput`, `ResizeProfile`, `UploadOriginalOpts` |
| `…/drivers.js` | Extension contracts, queue routing and metrics<br>`ImageEngine`, `LockStore`, `LogMetrics`, `MediaStore`, `NoopMetrics`, `ResizeMetrics`, `ResizeStorage`, `RoutingTaskQueue`, `SharpEngine`, `SourceDecoder`, `TaskQueue`, `carrierOf`, `DecodeBox`, `RenderOptions`, `SourceInfo`, `DatabaseDriver`, `DatabaseParts`, `DriverContext`, `DriverRegistry`, `QueueDriver`, `QueueDriverContext`, `QueueEntry`, `QueueSection`, `StorageDriver`, `EncodedImage`, `EncodeRequest`, `EngineCallOptions`, `EngineVerification`, `ResizeRequest`, `LockOperationOptions`, `MediaCommit`, `MediaCommitResult`, `MediaInvalidation`, `MediaInvalidationResult`, `MediaWriteExpectation`, `MetricContext`, `MetricLabels`, `StorageDownloadOptions`, `StorageUploadArgs`, `ClaimedTask`, `ClaimOptions`, `FailOptions`, `LeasedTask`, `NewTask`, `QueueOperationOptions`, `TaskAddResult`, `TaskEvent`, `TaskEventHandler`, `LogMetricsOptions`, `Route`, `RoutingTaskQueueOptions`, `CoordinationOptions`, `DatabaseQueueConfig`, `DeferredDelete`, `FrameworkWorkerConfig`, `LocalStorageConfig`, `LoadedMedia`, `MediaLike`, `MissingPreview`, `MongoDatabaseConfig`, `OriginalFormat`, `PreviewFormat`, `PreviewScope`, `QueueConfig`, `QueueTimingOptions`, `ResizeConfig`, `ResizeFailOn`, `ResizeLimits`, `ResizeLogger`, `S3StorageConfig`, `SqsQueueConfig`, `StorageConfig`, `StorageRef` |
| `…/pipeline.js` | Image transforms and hooks<br>`rasterToSharp`, `sharpToRaster`, `Raster`, `RasterInfo`, `HookName`, `HookSignatures`, `HookTaps`, `BeforeStep`, `Pipeline`, `VariantStep`, `ProfileGeometry`, `ProfileVariant` |
| `…/errors.js` | Error classes<br>`ResizeConfigError`, `ResizeError`, `ResizeGenerateError`, `ResizeMediaError`, `ResizeNoOriginalError`, `ResizeOriginalError`, `ResizeSecurityError`, `ResizeSetupError`, `ResizeStorageError`, `ResizeErrorOptions` |
| `…/testing.js` | Registry isolation in tests<br>`resetResizerForTests` |
| `…/config/resize.js` | Image and queue defaults<br>default export, `defaultCoordination`, `defaultQueueOptions` |
| `…/framework.js` | Framework integration<br>`FrameworkLockStore`, `FrameworkMediaStore`, `FrameworkResizer`, `ResizeTaskModel`, `ResizeWorker`, `defaultWorkerOptions`, `resizeMediaPaths`, `resizeMediaSchemaFragment`, `runResizeWorker`, `DatabaseQueueConfig`, `FrameworkResizeConfig`, `LocalStorageConfig`, `PartialFrameworkResizeConfig`, `QueueConfig`, `S3StorageConfig`, `SqsQueueConfig`, `StorageConfig`, `FrameworkMediaStoreOptions`, `TResizeTask`, `FrameworkResizerOptions` |
| `…/framework/ResizeTaskModel.js` | Model import for framework code generation<br>default export, `TResizeTask` |
| `…/drivers/fs.js` | Local files<br>`LocalFsStorage`, `LocalFsStorageOptions` |
| `…/drivers/s3.js` | Object storage<br>`S3Storage`, `S3StorageOptions` |
| `…/drivers/mongo.js` | MongoDB persistence<br>`MongoDatabase`, `MongoLockStore`, `MongoMediaStore`, `MongoTaskQueue`, `createResizeModels`, `mongoParts`, `resizeLockFields`, `resizeLockIndexes`, `resizeMediaPaths`, `resizeMediaSchemaFragment`, `resizeSchemaOptions`, `resizeTaskFields`, `resizeTaskIndexes`, `MongoLockModel`, `MongoLockStoreOptions`, `MongoMediaModel`, `MongoMediaStoreOptions`, `MongoMediaUpdateOptions`, `CreateResizeModelsOptions`, `MongoParts`, `MongoPartsOptions`, `MongoTaskQueueOptions` |
| `…/drivers/sqs.js` | Polling queue<br>`SqsTaskQueue`, `SqsTaskQueueOptions` |
| `…/package.json` | Package metadata |

## Development

| Command | What it does |
|---|---|
| `npm test` | All tests. The core tests need no framework app and no database |
| `npm run types:check` | Types of the code, then of the tests |
| `npm run check` | Biome |
| `npm run build`, `npm run smoke` | Build the package and try it. Run both before a release |
| `node --experimental-strip-types bench/renderOnce.ts [rounds]` | Compares the render speed with a baseline |

## License

MIT
