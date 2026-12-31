# Upgrading `@adaptivestone/framework-module-resize`

Read every section from your version up to the newest. A newer section can change a call that an
older section names, and then the newer one wins. The [changelog](./CHANGELOG.md) lists what each
release changed.

For every upgrade:

- Deploy the API and the workers together, with the same profiles, settings and pipeline versions.
- Create new indexes in a migration, before the API and the workers start.
- Call `await resizer.verify()` at boot. It refuses a config or a schema that no longer fits.

## From 0.8.1 to 0.9.0

This includes the changes of 0.8.2, which was never published. Stored previews, indexes and the
built-in models stay as they are. Both versions can use one database and one queue during the deploy,
and you can go back to 0.8.1 without a change to the data. One exception: 0.8.1 cannot render an SVG
sized in `mm`, `cm`, `in`, `pt` or `pc`, which 0.9.0 accepts.

**Check in every app**

1. **Cleanup is off by default.** If you relied on it (you call `drainCleanup()` or set
   `cleanupRetentionMs`), add `cleanup: true` to the image config in the same deploy: files replaced
   in between are never recorded. `verify()` warns you only if you set `cleanupRetentionMs`. Without
   `cleanup: true` the module does not record replaced files, so they stay in storage, and so does a
   file it uploaded for a preview that was not recorded (the original changed during the render, for
   example). Then `revoke()` deletes only the files of the stored previews, not files that were
   replaced earlier. Entries already in `resizeCleanup` can still be deleted with `drainCleanup()`.
   Leave cleanup off when two documents or two databases can name the same preview file. See
   [Deleting files](./README.md#deleting-files).
2. **Remove unknown keys from the image config.** A misspelled or old key was ignored, and now
   stops the app with `RESIZE_CONFIG_INVALID`. The error comes from `verify()`, at worker start, or
   from `createResizer()` itself. It holds at every depth, except inside `encode.formats`. The
   message lists the valid keys. The top level accepts `upload`, `animated`, `encode`, `limits`,
   `concurrency`, `cleanup` and `cleanupRetentionMs`. The other sections (`mediaModelName`,
   `storage`, `database`, `queue`, `queues`, `worker` and `coordination`) stay.
   Unknown keys in `storage` and in an entry of `queues` are ignored, so check those yourself. If a
   key worked in an old version, look in [Removed keys](#removed-keys).
3. **Check pipeline objects.** They accept only `beforeSteps`, `steps` and `version`. A misspelled
   key, such as `beforeStep`, now fails at construction.
4. **Delete `worker.enabled`.** The key is refused in the API and in the worker. To run a worker,
   start `npm run cli ResizeWorker`. Where `enabled: false` kept a worker idle, do not start it.
5. **Delete `stale` from profiles and `serveStale` from pipelines.** `read()` has no status `stale`
   any more, so remove your checks for it. With `stale: 'same-source-and-pipeline'` the old preview
   was served after a change of quality. Now it is `missing` until `ensure()` has made the new one.
6. **Uploads are decoded once.** `uploadOriginal()` refuses a damaged file with
   `RESIZE_ORIGINAL_DAMAGED`. The API process pays for the decode: an AVIF of 12 megapixels needs
   about 300 MB for a moment. Set `upload: { verify: 'none' }` to read only the header, as before.
7. **SVG is off by default**, for `uploadOriginal()` and `adoptOriginal()`. To accept it, list the
   formats: `upload: { formats: ['jpeg', 'png', 'webp', 'avif', 'gif', 'svg'] }`. SVG originals that
   you already have are still rendered. An upload now measures an SVG in a separate process, as a
   worker draws it. So the API needs what the worker needs: `--allow-child-process` under Node's
   permission model, and in a bundle `svgRasterChild.js` next to it. If you do not list `'svg'`,
   remove it from every `accept.formats`: a format that `upload.formats` does not list fails each
   upload of that call, also of a JPEG, with `RESIZE_UPLOAD_ACCEPT_INVALID`. If your own code opens
   an upload with Sharp before the module does, a hostile SVG can still crash the process: see
   [Stored originals](./README.md#stored-originals-svg-and-namespace).
8. **Pass the media id as a string** to `invalidate()`, `revoke()` and `drainCleanup()`:
   `file.id`, not `file._id`. They now refuse an ObjectId, which TypeScript never allowed.

**If you use `formatPictureUrls()`**, it is removed, with the type `PictureUrls`. This gives the same
JSON:

```ts
type Picture = { url: string; contentType: string; width?: number; height?: number };

const sizes: Record<string, Record<string, Picture>> = {};
for (const entry of resizer.read(file, ['card', 'gallery'])) {
  if (entry.status !== 'ready') continue;
  const { profile, format, url, contentType, width, height } = entry;
  sizes[profile] = { ...sizes[profile], [format]: { url, contentType, width, height } };
}
const picture = { sizes, id: String(file.id) }; // was formatPictureUrls(view, { id })
```

**If you listen to `resize:<hook>` on the app event bus**, or pass the `events` option, which is now
refused, register a hook. Search your code for `resize:`, with the colon: an old listener fails
nowhere, it is only never called. The module waits for hooks, so keep them short:

```ts
// before: app.events.on('resize:onPreviewGenerated', onPreview);
resizer.hook('onPreviewGenerated', onPreview);
```

**If you pass `engine`, `decoders` or `metrics`**, remove the option. Each is refused with
`RESIZE_CONFIG_INVALID`.

- `engine`: Sharp resizes and encodes. Change pixels in a pipeline step.
  Previews of an engine whose `id` was not `sharp` are made again.
- `decoders`: convert HEIC, PDF and similar files before the upload, and replace the originals that
  are already stored in such a format. A step can type its source as
  `Parameters<BeforeStep>[1]['source']`.
- `metrics`: feed your backend from the [hooks](./README.md#hooks). Uploads and reads have no hook:
  count them where your code calls `uploadOriginal()` and `read()`. To silence the log lines, pass a
  `logger` whose `info` does nothing.

**If your `queues` use both drivers**, choose one, and let the old workers finish the tasks of the
other. With SQS, give every entry the same `region` and `endpoint`.

**If your code checks error codes**, search it for the removed ones in the
[changelog](./CHANGELOG.md#090). A missing AWS package is now `RESIZE_PEER_MISSING`, not
`ERR_MODULE_NOT_FOUND`. The class `ResizeGenerateError` is gone, with its fields `requested`,
`failed` and `missing`: check for the code `RESIZE_WORKER_INCOMPLETE`, and throw a `ResizeError` where
your code created one. To see which previews are missing, call `read()`.

**If you render animations** (`animated: true`), check the memory of each process that renders. It
holds the frames at the size of the original, even for a small preview: up to 200 MB of raw pixels
per task at the default `limits.sourcePixels`. That limit now counts one frame at upload, so longer
animations are accepted. `limits.previewMemoryBytes` refuses a preview that needs too much.

**If you use SQS**, keep `leaseMs` and `retryBackoffMs.max` at or below 43,200,000 ms (12 hours).
Workers that serve different Resizers need queues of their own: a worker no longer gives back a task
of a Resizer that it does not serve. The task fails there, and can end up dead.

**If you wrote your own driver or schema**

- `drivers` accepts only `storage`. Pass the other parts themselves: `tasks`, `media` and `locks`.
  `MongoDatabase` and the types of queue and database drivers are gone:
  `mongoParts(connection, { mediaModel })` builds the MongoDB parts.
- A function that builds a driver, and the `fromConfig` of a storage driver, must return the driver,
  not a promise. Connect on the first call, and check the connection in the driver's `verify()`.
- `RoutingTaskQueue`, `carrierOf` and `routeOf` are removed. One task queue serves every name:
  `MongoTaskQueue` takes the names in `queues` and the timing from `getTiming(queue)`, and
  `SqsTaskQueue` takes a URL or `{ queueUrl, deadLetterQueueUrl, waitTimeSeconds }` for each name.
- Task queue: `findActive` is no longer called, and its type `EnqueueReceipt` is gone. A queue with
  `gatesByTask` must return the active task's variants from `add()`:
  `{ status: 'in-flight', taskId, previews }`. Without both, variants that are already queued are
  reported as `RESIZE_TASK_IN_FLIGHT`, not as accepted.
- Media store: read from the primary. `invalidatePreviews()` no longer returns `generations`. The
  worker no longer checks that your store kept every field of a row. A lost field makes the preview
  render again and again, so test that a stored row reads back unchanged. After a `revoke`,
  `notBefore` is the Unix epoch.
- MongoDB preview schema: declare `actualWidth` and `actualHeight`, if you have them, as numbers.
- A pipeline or an S3 option given by a class getter is now read. If that adds a pipeline `version`,
  its previews are made again.

**Optional.** If your media collection has documents from before the module, store the empty fields on
them once, with the migration in step 4 of the [Quick start](./README.md#quick-start). A late
`save()` of such a document can erase its first previews.

**Optional.** `read()`, `url()` and `resizer.storage` need no `await resizer.ready()` before them any
more. Keep `await resizer.verify()` at boot.

**Optional.** New previews are sampled a little differently, because every profile of a pipeline now
shares one size of the source. Stored ones stay. To remake them, change the pipeline's `version`. A
large profile can make the small ones of its pipeline slower: give it a pipeline of its own.

## From 0.8.0 to 0.8.1

- Custom MongoDB models: declare `original.storageRef`, `previews` and `resizeCleanup` as
  [the storage contract](./docs/storage.md) says, or `verify()` refuses the model.
- Remove `force: false` and the formats `raw`, `dz` and `tile` from the encoder settings. If they
  stored broken files, fix the settings and call `invalidate()` for those media.
- S3: set `region` or `publicBaseUrl` if the region came only from an injected client or an SDK
  profile.
- SVG with `beforeSteps`: new previews can differ. Change the pipeline's `version` to remake old
  ones.

## From 0.7.0 to 0.8.0

1. If you used the experimental Lambda handler, stop the producers, let it finish, and move to a
   worker that polls SQS.
2. Move `mode`, `width`, `height` and `upscale` out of `geometry`, onto the profile. Remove unknown
   profile keys. With WebP only, you can drop `formats`.
3. Remove `defaultFrameworkResizeConfig`. Write only the keys you change. Arrays and
   `encode.formats` still replace the whole default.
4. Change `const rows = await resizer.ensure(…)` to `const { results } = await resizer.ensure(…)`, and
   `readAndQueue(…).demand` to `.results`. `ok` also means "accepted by the queue". `ready` means
   that every preview is stored.
5. Update imports: driver contracts and storage types from `…/drivers.js`, raster helpers and hook
   types from `…/pipeline.js`, error subclasses from `…/errors.js`, and `resetResizerForTests` from
   `…/testing.js`. `ResizeError` stays in the main entry.
6. Replace a copied (`--eject`) task model with a subclass, and keep its file name:

```ts
import ResizeTaskModel from '@adaptivestone/framework-module-resize/framework/ResizeTaskModel.js';

export default class ResizeTask extends ResizeTaskModel {
  // Only if you have fields or indexes of your own:
  static get modelSchema() {
    return { ...super.modelSchema, tenant: { type: String } } as const;
  }
  static initHooks(schema: Parameters<typeof ResizeTaskModel.initHooks>[0]) {
    super.initHooks(schema);
    schema.index({ tenant: 1 });
  }
}
```

7. A custom `MediaStore.loadMedia` returns `null` or the document with its whole `previews` array
   (`[]` when empty). Put `...resizeMediaPaths` in every projection.

## From 0.6.1 to 0.7.0

Stop the producers and let the old workers finish the tasks of every profile you change. Then deploy,
and request those previews again.

| In 0.6 | In 0.7 |
|---|---|
| `{ mode: 'width', width: 640 }` | `{ mode: 'inside', width: 640 }` |
| `{ mode: 'height', height: 480 }` | `{ mode: 'inside', height: 480 }` |
| `encode.sharpen.fit` | `encode.sharpen.inside` |
| top-level `formats` | `formats` on each profile |
| `createResizer({ config, profiles, storage, media, queue })` | `createResizer(config, { profiles, storage, media, tasks: queue })` |
| `resize-scaffold --eager` | `resize-scaffold --inline` |
| the types `HookFn`, `ObserverName`, `ProfileOptions` | `HookSignatures[HookName]`, `HookName`, `CreateResizerOptions` |

- Previews with one side were sharpened, and are not any more. `encode.sharpen.inside: true` turns it
  on for every `inside` profile, those with two sides too.
- Remove the last `ctx` argument from hooks, and `meta.ctx` from steps. Read `profile`, `geometry` and
  `format` from `meta.variant`.

## From 0.6.0 to 0.6.1

- Count final failures with `onTaskDeadLettered`. `onTaskFailed` now also fires when a delivery
  fails while new work keeps the task alive.
- If a `beforeStep` changes the size of an SVG, change the pipeline's `version` to remake its
  previews.

## From 0.5.x to 0.6.0

1. Stop the producers and let the old workers finish every task. The task format changed.
2. Spread the current `resizeMediaSchemaFragment` in the media model, and use `resizeMediaPaths` in
   projections.
3. Give every stored original a `sourceRevision` once: a unique string, such as a random UUID. For a
   new original, save the whole result of `uploadOriginal()` or `adoptOriginal()`.
4. Move your sizes to [`profiles`](./README.md#profiles), and rename `variantSteps` to `steps`. Set
   `upscale: true` where a preview must be larger than its original.
5. Replace the old calls:

| 0.5 | 0.6 and later |
|---|---|
| `resolve({ media, sizes, enqueueMissing: false })` | `resizer.read(media, names)` |
| `resolve({ media, sizes })` | `await resizer.readAndQueue(media, names)` |
| `prewarm({ media, sizes, queue })` | `await resizer.ensure(id, names, { mode: 'queue', queue })` |
| `generate({ media, sizes })` | save the original, then `await resizer.ensure(id, names, { mode: 'inline' })` |
| `invalidate({ media, pipeline })` | `await resizer.invalidate({ mediaId, pipeline })` |
| filters, `maxSize`, `{ fit: true }` | one profile for each result |
| `isCatalogCovered` | check that every `read()` entry is `ready` |
| the hooks `resolveSizes`, `beforeEnqueue`, `formatPublicUrls` | choose the names and build the response in your code |

6. Without the framework, `await createResizer(…)` and pass the result to
   `runWorker({ resizers: [resizer] })`. A plain `new Resizer` needs `register: true` for
   `getResizer()`.
7. Remove code that deletes replaced files in `onPreviewReplaced`. With cleanup on, they stay for 24
   hours, and then your scheduled `drainCleanup()` deletes them. `revoke()` deletes at once.
8. A custom media store implements `commit` and `invalidatePreviews`: see
   [the storage contract](./docs/storage.md).

Old previews do not match the new profiles, so they are made again on demand. Call `invalidate()` to
remove the old rows.

## From 0.4.x to 0.5.0

Before `npm i`:

1. Decide who deletes files. 0.5 deletes a replaced file at once, 0.6 to 0.8 keep it until
   `drainCleanup()`, and from 0.9.0 cleanup is off. If it is on, S3 needs `s3:DeleteObject` on
   `bucketPublic`. Set `cleanup: false`, and never call `deleteMedia()`, when documents share preview
   files, or when another database (a staging copy, for example) names the same files. The same goes
   for `revoke()`.
2. A custom storage may have `delete(ref)` only if every upload gets a new ref. It must resolve when
   the object is already gone.

After it:

- Delete a media with `findOneAndDelete()`, then call `deleteMedia({ media })` with the document it
  returned. Do this outside a transaction.
- Never adopt a preview's own file as an original. Copy it to a new key first.
- `worker.stopGraceMs` is new and optional. Give the container at least 10 s more than that to stop.
- Update alerts that match "their files are not deleted" in the log line for replaced previews.

## From 0.3.x to 0.4.0

Before `npm i`:

1. Move `@aws-sdk/client-s3` off 3.729 to 3.734. npm refuses these versions, but
   `--legacy-peer-deps`, `--force`, pnpm and yarn install them.
2. Add `await resizer.verify()` at boot. These settings are now refused, and without that check reads
   serve nothing until you fix them:

| Setting | Fix |
|---|---|
| S3 `publicUrl` | `publicBaseUrl`. From 0.9.0 the old name is ignored, and URLs point at the bucket |
| `leaseMs`, `idlePollMs`, `taskTimeoutMs` or `summaryIntervalMs` above 2147483647 | a lower value |
| `limits.processingTimeoutSeconds` above 3600 | a lower value |
| an empty `rootDir` or `privateRootDir` | `'.'` is the same folder |
| `engine` or `decoders` in a config | nothing: both are removed in 0.9.0 |
| a format this Sharp build cannot write, or `JPG` for `jpeg` | remove or rename it |

After it:

- Rewrite `variantSteps`: a step gets and returns a `Raster`. `verify()` does not run steps, so check
  the first new previews. Search for steps that catch errors and return the image: they lose the
  watermark without a message.

```ts
// before: (img) => img.composite([{ input: logo, gravity: 'southeast' }])
async (r) => sharpToRaster(rasterToSharp(r).composite([{ input: logo, gravity: 'southeast' }]))
```

- Steps need more memory: 975 MB in place of 590 MB in our test with large previews of a 24 MP photo.
- Originals over 256 MiB are refused. Raise `limits.sourceBytes`, not only `upload.maxBytes`.
- Damaged originals fail. Catch `ResizeError` in upload routes, or set `upload.verify: 'decode'`.
- A hand-written schema with strict preview rows needs `sizeKey`, `format` and `contentType`
  (`String`) and `storageRef` (`Mixed`).
- Do not deploy the worker command with `worker.enabled: false`: it now exits 1.
- Alert on `error` lines or on `is dead`. A failed variant is only a `warn`.
- Add `/var/` to `.gitignore` if you use the scaffold's local storage: private originals are in
  `./var/media-private`.
- A sweep of unused files must list the objects first and read the rows after. It must keep every
  `original.storageRef`, and delete only objects older than a day and more than twice `taskTimeoutMs`.

## From 0.2.x to 0.3.0

1. Let the old workers finish every task, then stop them.
2. Convert your media documents: `original.storageRef` and `previews[].storageRef` replace the fields
   `key` and `bucket`. The module does not read or convert the old fields. Spread
   `resizeMediaSchemaFragment` in the media model, and keep `minimize: false`.
3. Construct the Resizer in `src/resizer.ts` with `new FrameworkResizer({ … })` from
   `…/framework.js`. Import `resizeMediaSchemaFragment` and `resizeMediaPaths` from there too.
4. Move the settings to `src/config/resize.ts`. Queues are defined by name:

```ts
export default {
  mediaModelName: 'File',
  storage: { driver: 's3', bucketPublic: 'previews', bucketPrivate: 'originals' },
  queue: 'default', // a key of `queues`, or false
  queues: {
    default: { driver: 'database', maxAttempts: 8 },
    bulk: { driver: 'sqs', queueUrl: 'https://sqs.eu-west-1.amazonaws.com/123456789012/bulk' },
  },
  worker: { enabled: true },
} satisfies FrameworkResizeConfig;
```

5. Only this file may hold `queues`, `worker` and `coordination`. A second Resizer reads its own file
   (`configName`) and names one of these queues. Every queue needs a worker:
   `npm run cli ResizeWorker -- --queue=default --queue=bulk`.
6. Delete `src/models/ResizeTask.ts` and `src/commands/ResizeWorker.ts`, and run
   `npx --no -- resize-scaffold` to create them again.
7. In a migration, before the new API and workers start, create both indexes of `ResizeTask`: the
   unique gate index `{ resizer: 1, fileId: 1, pipeline: 1, queue: 1 }`, partial on `active: true`,
   and the claim index `{ queue: 1, status: 1, availableAt: 1 }`. Then drop
   `{ status: 1, createdAt: 1 }` and the index with `requestKey`.
8. Rewrite `beforeSteps`: they get and return a `Raster`, like the step shown under 0.4.0. Under
   Node's permission model, SVG needs `--allow-child-process`.
9. The original is never served. Give an owner `storage.signedUrl(original.storageRef, seconds)`.
10. Expect every old preview to be made again, and plan workers and storage for it.
11. Custom drivers: implement the contracts under [Drivers](./README.md#drivers).

## Removed keys

From 0.9.0 the module does not name the new key. An old image or `worker` key, or an object in
`queue`, is `RESIZE_CONFIG_INVALID`. An old key in `storage` or in an entry of `queues` is ignored.

| Old key | Use instead |
|---|---|
| `formats`, `webpAvifOnly` | `formats` on each profile |
| `maxSize` | `width` and `height` of a profile |
| `encode.quality.<format>`, `encode.effort.<format>` | `encode.formats.<format>.quality`, `encode.formats.<format>.effort` |
| `encode.mozjpeg`, `encode.chromaSubsampling` | the same keys in `encode.formats.jpeg` |
| `encode.flattenBackground` | `encode.flatten.background` |
| `encode.sharpen.fit` | `encode.sharpen.inside` |
| `worker.concurrency` | top-level `concurrency` |
| `queue: { … }`, `queue.queues` | one entry per name in `queues`, and `queue: '<name>'` |
| `lockTtlMs.failed`, `lockTtlMs.dispatch` | `coordination.cooldownMs`, `coordination.gateTtlMs`. Set `gateTtlMs` to your longest queue wait |
| `lockTtlMs.worker` | nothing |
| `ResizeWorker --config=<name>` | nothing: the worker reads `src/config/resize.ts` |
| S3 `publicUrl` | `publicBaseUrl` |
