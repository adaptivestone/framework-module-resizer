# 0.9.0

Before you upgrade, read [upgrading from 0.8.1](./UPGRADING.md#from-081-to-090). Version 0.8.2 was
never published: its changes are part of this release.

**Breaking changes**

- `cleanup` is `false` by default. If you call `drainCleanup()` or set `cleanupRetentionMs`, set
  `cleanup: true`. Before, retired files were only recorded on the media document, and nothing
  deleted them until the host drained them.
- `worker.enabled` is removed, and the key is refused. The `ResizeWorker` command always runs.
- `upload.verify` is `'decode'` by default, so a damaged file is refused at upload.
- `upload.formats` has no `'svg'` by default. List it to accept SVG, also in `adoptOriginal()`.
- `stale` on a profile, `serveStale` on a pipeline and the status `stale` of `read()` are removed. A
  preview is `ready`, `missing` or `unavailable`.
- `formatPictureUrls()` and the `PictureUrls` type are removed. Build your response from `read()`.
- The `events` option is removed, and hooks no longer appear on the app event bus as
  `resize:<hook>`. Use `hooks:` or `resizer.hook(name, fn)`.
- An unknown image setting is `RESIZE_CONFIG_INVALID`, at any depth except inside `encode.formats`.
  Before, a misspelled key was ignored, so an upgrade can fail at boot.
- The old names of removed settings have no message of their own any more. In a storage or queue
  section they are ignored, also `publicUrl` and `lockTtlMs`.
- All `queues` use one driver, `'database'` or `'sqs'`, and every SQS entry has the same `region` and
  `endpoint`. Before, each queue could have its own.
- The options `engine`, `decoders` and `metrics` are removed, with `resizer.metrics` and their types.
  Sharp reads and writes every image. The log lines stay, and the hooks can feed a metrics backend.
- SQS: `leaseMs` and `retryBackoffMs.max` above 12 hours are refused.
- A missing AWS package is `RESIZE_PEER_MISSING` from `verify()` and from the first call that needs
  it. Before, the import of `…/drivers/s3.js` or `…/drivers/sqs.js` failed.
- When a queue or lock call fails, the `reason` of `unconfirmed` is the error's own code, such as
  `RESIZE_QUEUE_TIMEOUT` or `RESIZE_MONGO_MODEL_MISSING`, and `retryable` is the error's own too.
  Before, the reason was always `RESIZE_ENQUEUE_QUEUE_FAILED`, `RESIZE_ENQUEUE_LOCK_FAILED` or
  `RESIZE_ENQUEUE_UNCONFIRMED`, which stay for errors without a code.
- `ResizeGenerateError` is removed, with its fields `requested`, `failed` and `missing`. A task that
  could not make every preview fails with a `ResizeError`, whose `code` is
  `RESIZE_WORKER_INCOMPLETE` as before.
- The worker's `--config` flag, refused since 0.3.0, no longer exists.
- `resizer.hasPipeline()` is removed.
- These codes are removed: `RESIZE_CONFIG_REMOVED_KEY`, `RESIZE_DECODER_INVALID`,
  `RESIZE_DECODER_MISSING`, `RESIZE_DRIVER_CONFLICT`, `RESIZE_ENGINE_INVALID`,
  `RESIZE_ENQUEUE_CONFIRM_FAILED`, `RESIZE_ENQUEUE_VARIANT_CONFLICT`, `RESIZE_GENERATE_FAILED`,
  `RESIZE_METRICS_INVALID`, `RESIZE_NOT_READY`, `RESIZE_ORIGINAL_PUBLIC_REFUSED`,
  `RESIZE_QUEUE_ROUTES_INVALID` and `RESIZE_SVG_PUBLIC_PREVIEW`.

**Breaking changes for your own drivers and pipelines**

- `drivers` names storage drivers only. Pass a queue of your own as `tasks`, and a media store as
  `media`.
- `RoutingTaskQueue`, `carrierOf` and `TaskQueue.routeOf` are removed, with their types. One task
  queue serves every queue name.
- `MongoDatabase` is removed: `mongoParts()` builds the same parts. So are the types of queue and
  database drivers, and the classes `SharpEngine`, `LogMetrics` and `NoopMetrics`.
- A function that builds a driver must be synchronous, and so must the `fromConfig` of a storage
  driver. A promise is `RESIZE_DRIVER_INVALID`.
- Task queues: `findActive` and its type `EnqueueReceipt` are removed from the contract. When
  `add()` answers `in-flight`, its `taskId` and `previews` say which variants the active task holds.
  A stopping worker no longer aborts a waiting `claim()`, so keep the wait short. `release()` is
  called only when a worker stops: a task of a Resizer that the worker does not know now fails, and
  is tried again after its backoff.
- Media stores: `invalidatePreviews()` resolves only `status` and `removed`, without `generations`.
  The worker no longer reads rows back to check that the store kept them. Only `MongoMediaStore`
  throws `RESIZE_MEDIA_ROW_NOT_KEPT` now, and it can be retried.
- The type `QueueTimingOptions` requires `operationTimeoutMs` and `enqueueTimeoutMs`. The options
  take a `Partial` of it, as before.
- `verify()` refuses a custom preview schema whose `actualWidth` or `actualHeight` is not a number.
- An unknown key in a plain pipeline object, such as `beforeStep`, fails at construction. So does a
  `pipelines` option that is not a plain object: before, a `Map` was ignored without a word.

**Features**

- The hooks `onPreviewGenerated` and `onPreviewReplaced` get `{ mediaId }` as their second argument.
  `onPreviewReplaced` also names a file that was uploaded for a preview which could not be recorded.
- `limits.previewMemoryBytes` refuses a preview that would hold too much raw pixel memory, with
  `RESIZE_SOURCE_TOO_LARGE`. The lighter previews are still made. It is not set by default.
- SVG originals sized in `mm`, `cm`, `in`, `pt` or `pc` are accepted.
- `limits.sourcePixels` counts one frame at upload, as it already did in `adoptOriginal()`.
- Fewer MongoDB queries: one less for a worker task that stores all its previews, for an inline
  replace with `cleanup` off, and for a read during a cooldown.
- `read()`, `url()` and `resizer.storage` work without `await resizer.ready()` before them.
- The option `storage` of `FrameworkResizer` and `createResizer()` can be a function, which is called
  on first use.
- A storage can have a `verify()`, which `resizer.verify()` calls.
- `SqsTaskQueue` takes a URL or `{ queueUrl, deadLetterQueueUrl, waitTimeSeconds }` for each queue.
- A custom queue may add `checkTiming(queue, timing)` to refuse timing it cannot serve, and
  `prepare()` to load what its first call needs outside the time limit of a request.
- `verify()` warns when `cleanupRetentionMs` is set and `cleanup` is not.
- The log summary calls the worker's time without work `average idle time`. It was `average wait`,
  which read like the wait of the tasks.

**Fixes**

- An inline `ensure()` keeps its other previews when another writer stores one of them first. Before,
  it reported all of them as `superseded` and stored none.
- A preview has the same pixels whether it is rendered alone, in a batch, or beside cached ones.
- A profile that enlarges an SVG no longer changes, slows or fails the smaller ones, unless the
  pipeline has `beforeSteps`. Enlarged text and shapes keep their proportions.
- A task that also names a retired profile or format saves its other previews before it fails.
- MongoDB confirms a queued task on a majority. A task that has just finished is never reported as
  in flight.
- `LocalFsStorage` refuses to write a private file into `rootDir` when that folder is inside
  `privateRootDir`.
- The media is always read from the MongoDB primary. Before, with `secondaryPreferred`, a `revoke`
  could delete nothing.
- `revoke` for one pipeline leaves the files of the other pipelines alone.
- Retention is measured on the MongoDB clock.
- A drain keeps a file that a preview names by a `Buffer` locator, also when many entries are due.
- S3 and pipeline options given through class getters are read.
- S3 URLs of a bucket with a dot in its name use the path style, which the certificate of AWS covers.
- An inline `ensure()` logs the error behind the reason `driver`, such as a refused download.
- A stopping SQS worker gives back the task that its last long poll brings. Before, that task waited
  for a whole lease.
- Rendering and queues keep working when the host's logger throws.
- An SVG is measured in a separate process, as it is drawn. Before, a hostile SVG of a few KB could
  block your own process for minutes, or crash it, also where SVG was refused.
- `uploadOriginal()` and `adoptOriginal()` refuse markup and gzip unread when SVG is not accepted. A
  web page or a gzip file now gets `RESIZE_ORIGINAL_FORMAT_DISABLED`, not `RESIZE_ORIGINAL_INVALID`.
- `invalidate()`, `revoke()` and `drainCleanup()` refuse a `mediaId` that is not a non-empty string.
  Before, MongoDB read an object such as `{ $ne: null }` as a query, and another document lost its
  previews.
- `deleteMedia()` refuses an `originals` other than `'retain'` or `'delete'`. Before, it kept the
  original without a word.
- A task whose original was removed completes. Before it was dead, and the next original of that
  document waited 10 minutes for its previews.
- With the database queue, previews that join a waiting task get all its attempts.
- A GIF with the highest loop count, and an animation with a frame of more than 65 seconds, get their
  animated preview. Such a frame is shown for 65 seconds. Before, the task failed on every attempt.
- A WebP of more than 10,000 frames is refused. Before, a file of 4 MB kept a thread busy for many
  seconds, and no time limit stopped it.
- The process that draws an SVG ends itself after its time limit, also when its worker was killed.
- A hook set to `undefined` is ignored. Before, every event logged an error.

# 0.8.1

See [upgrading from 0.8.0](./UPGRADING.md#from-080-to-081).

**Fixes**

- Overlapping MongoDB requests merge in one atomic write. A duplicate schedules no extra delivery.
- `verify()` refuses a media schema that drops storage refs or cannot hold preview and cleanup rows.
- Settings that make Sharp write another format are refused: `force: false`, `raw`, `dz`, `tile`.
- SVG `beforeSteps` get the same input scale for every request.
- Time spent in `claim` counts against the lease. If a renewal times out, the task is left for
  another delivery.
- S3 URLs use `AWS_REGION` when the code sets no region.
- SQS acknowledgements and dead-letters keep working when a logger throws.
- `uploadOriginal` accepts a `Uint8Array` from another JavaScript realm.

# 0.8.0

See [upgrading from 0.7.0](./UPGRADING.md#from-070-to-080).

**Breaking changes**

- Profiles are flat: `mode`, `width`, `height` and `upscale` move out of `geometry`. WebP is the
  default output. Unknown keys fail at setup.
- `ensure` and `readAndQueue` return a report: `ok`, `ready`, `issues` and `results`.
- `MediaStore.loadMedia` returns the whole `previews` array (type `LoadedMedia`).
- Both keys of `PictureUrls` can be missing: check them before you read a URL.
- The main entry holds application code only. Import driver contracts from `…/drivers.js`, raster
  helpers and hook types from `…/pipeline.js`, error subclasses from `…/errors.js`, and test helpers
  from `…/testing.js`.
- `defaultFrameworkResizeConfig` is removed: a config holds only what it changes.
- The constructor's `config` option refuses `worker`, `queues` and `coordination` in TypeScript.
- The experimental Lambda entry and `resize-scaffold --eject` are removed. SQS polling stays.
- `resize-scaffold --check` only checks files and references.

**Features**

- `resizer.url(media, name)` reads one stored preview.
- `ensure` takes one name or a list, and needs no mode: it uses the configured queue, or renders
  inline without one.
- `visibility` is optional in `uploadOriginal()`, and `private` by default.

**Fixes**

- A document loaded without `resizeGenerations` is loaded again before work is queued.
- A malformed `resizeCleanup` is reported before any file is deleted.
- A duplicate task costs one MongoDB read less.

# 0.7.0

See [upgrading from 0.6.1](./UPGRADING.md#from-061-to-070).

**Breaking changes**

- The modes `width` and `height` are removed. Use `inside` with one side.
- `encode.sharpen.fit` is now `encode.sharpen.inside`. Profiles with one side are no longer
  sharpened by default.
- The top-level `formats` is removed. Each profile declares its formats.
- `createResizer(config, options)` is the only signature.
- `resize-scaffold --eager` is now `--inline`.
- Steps and hooks no longer receive the empty `ctx`.
- The types `ProfileOptions`, `HookFn` and `ObserverName` are removed.

# 0.6.1

See [upgrading from 0.6.0](./UPGRADING.md#from-060-to-061).

**Fixes**

- When another worker stores part of a batch first, the previews still missing are tried again.
- A merged task saves the profiles it can, also when another profile has no matching recipe.
- A failed delivery with more work pending emits `onTaskFailed`. Only a dead task emits
  `onTaskDeadLettered`.
- Inline `ensure` reports `alreadyReady` when measuring the original proves a stored preview fresh.
- A failed delete no longer blocks later files in a cleanup batch.
- A step that resizes an SVG gives the same result in every batch.

# 0.6.0

See [upgrading from 0.5.x](./UPGRADING.md#from-05x-to-060).

**Breaking changes**

- `resolve`, `prewarm` and `generate` are replaced by `read`, `readAndQueue` and `ensure`.
- Sizes are named profiles. Raw sizes, filters, `maxSize` and the hooks `resolveSizes`,
  `beforeEnqueue` and `formatPublicUrls` are removed.
- `variantSteps` is now `steps`.
- `createResizer` returns a promise. Pass its result to `runWorker`, or set `register: true` for
  `getResizer`.
- `original.sourceRevision` is required. Existing records need a backfill.
- `invalidate` takes `{ mediaId, pipeline }`, not the media.
- Custom media stores implement `commit` and `invalidatePreviews` in place of `appendPreviews` and
  `replacePreviews`.
- Queued tasks have a new format. Drain the old ones first.
- A replaced file is no longer deleted at once. It is kept for 24 hours (`cleanupRetentionMs`), and
  then `drainCleanup()` deletes it.
- Previews are not enlarged by default, and outdated ones are hidden unless the profile allows them.

**Features**

- `revoke()` removes previews and their files at once.
- `read` is synchronous. Every format has its own result.
- Queue calls have deadlines: `enqueueTimeoutMs` and `operationTimeoutMs`.
- More work can join a task that is already running.
- Startup checks cover profiles, encoders and the media schema.

**Fixes**

- `invalidate` also stops renders that are already running from storing old previews.
- One animated preview no longer shortens another.

# 0.5.1

**Fixes**

- The `resize-scaffold` bin path is written as npm expects. Behaviour is the same as in 0.5.0.

# 0.5.0

Before you upgrade, read [`UPGRADING.md`](./UPGRADING.md): it lists what to change before you run
`npm i`.

**Breaking changes**

- The module deletes preview files its writes replace or leave unused. S3 needs `s3:DeleteObject`.
  `cleanup: false` turns this off.
- `MongoMediaStore` refuses a replace when the stored rows changed after the render started.
- A task that times out after a worker stop is given back to the queue, not failed.
- `onPreviewReplaced` fires after the cleanup, when the file is usually gone.
- `generate()` counts a refused preview in `failed`, and can throw `ResizeGenerateError` where 0.4
  returned.
- A storage driver's own `delete` must match `delete(ref): Promise<void>`.
- `media` in the option types is a `MediaInput`, not a `MediaLike`.
- A custom model-shaped `MongoMediaModel` gets new filter operators and `strictQuery: false`.
- The log line for replaced previews no longer says that their files are not deleted.

**Features**

- `deleteMedia({ media, originals? })` deletes the files of a deleted media.
- `worker.stopGraceMs` limits how long a worker stop takes, and `meta.signal` tells a step about it.
- `serveStale: false` on a pipeline never serves an outdated preview.
- `uploadOriginal({ accept })` narrows the upload rules for one call.
- S3 `cacheControl` sets the `Cache-Control` of public objects.
- Methods take a hydrated or lean document without a cast.

**Fixes**

- A `null` in `previews` is skipped.

# 0.4.1

Documentation and tests only.

# 0.4.0

Before you upgrade, read [`UPGRADING.md`](./UPGRADING.md): it lists what to change before you run
`npm i`.

**Breaking changes**

- A damaged original fails with `RESIZE_SOURCE_DAMAGED` and is not retried. `limits.failOn: 'none'`
  brings back the old rendering.
- `generate()` on a cut JPEG rejects with `ResizeMediaError`, not `ResizeGenerateError`.
- `limits.sourceBytes` (256 MiB) refuses larger originals, at upload too.
- A complete config must hold `upload.verify`, `limits.failOn` and `limits.sourceBytes`.
- `ResizeOriginalError` and `ResizeConfigError` are not retryable by default, and neither are
  `RESIZE_TASK_MAX_ATTEMPTS`, `RESIZE_MEDIA_NO_ID` and `RESIZE_SIZE_INVALID`.
- A task is dead at once when every missing variant failed with a final error.
- New codes for old failures: `RESIZE_ORIGINAL_INSPECT_FAILED` (an unknown decoder error at upload),
  `RESIZE_STORAGE_NOT_FOUND` (a missing object), `RESIZE_STORAGE_DOWNLOAD_INVALID` (a driver that
  returns no bytes), and `RESIZE_SOURCE_TOO_LARGE` for Sharp's own pixel limit.
- A worker that is disabled or has no queue makes its command return `false`, so the CLI exits 1.
- The types `FrameworkStorageConfig`, `FrameworkLocalStorageConfig` and `FrameworkS3StorageConfig`,
  and the S3 option `publicUrl`, are removed.
- `@aws-sdk/client-s3` 3.729 to 3.734 are not supported. npm refuses them, but
  `--legacy-peer-deps`, `--force`, pnpm and yarn install them.
- Originals read by a host decoder are private unless it sets `publicOriginals: true`.
- An empty `rootDir` or `privateRootDir` is refused.
- Timing above `2147483647` ms, and `limits.processingTimeoutSeconds` above 3600, are refused.
- A media store that loses preview fields fails the task with `RESIZE_MEDIA_ROW_NOT_KEPT`.
- Strict preview rows must declare `sizeKey`, `format`, `contentType` and `storageRef`.
- A custom model-shaped `MongoMediaModel` must accept `$or`, `$not` and `$type` in a filter.
- `variantSteps` take and return a `Raster`, not a Sharp instance.
- `verify()` refuses a format the engine cannot write, and an id in another case, such as `JPG`.
- A `decoders` key in a config is refused. Pass it in code.

**Features**

- `adoptOriginal()` and `hasOriginal()` bring stored objects onto the module without an upload.
- `upload.verify: 'decode'` finds a damaged file before it is stored.
- The `onPreviewReplaced` hook, and `width` and `height` in `formatPictureUrls`.
- A custom image engine can replace Sharp for resizing and encoding.
- An experimental SQS handler for Lambda (removed in 0.8.0).
- The worker logs each failed attempt as `warn` and each dead task as one `error` line.
- The scaffold adds `/var/` to `.gitignore`. Its command is `npx --no -- resize-scaffold`.

**Fixes**

- A hook that never settles no longer stops the worker.
- Measured dimensions cannot land on an original that was replaced during the render.
- An S3 download needs less memory, and S3 reads keys that hold a client's file name.
- `GenerateResult.replaced` no longer names a file that is still in use.
- Transparency added by a step gets the `encode.flatten` background in a JPEG, not black.
- A read on a Resizer that cannot start logs its error once, not on every read.

# 0.3.0

See [upgrading from 0.2.x](./UPGRADING.md#from-02x-to-030).

**Breaking changes**

Config:

- Queues are defined by name in `queues`. A Resizer's `queue` is a name or `false`, not an object.
- `queues`, `worker` and `coordination` are read only from `src/config/resize.ts`.
- `runResizeWorker({ configName })` and the worker's `--config` flag are removed.
- The `queue` option is now `queueName`, and `resizer.queue` is `resizer.queueName`.
- Several image keys moved: see [Removed keys](./UPGRADING.md#removed-keys).
- `worker.concurrency` is now the top-level `concurrency`. `lockTtlMs` is now `coordination`.
- Every id in `formats` needs an entry in `encode.formats`, also in a per-call list.
- `mediaModelName` must name a registered model, and the worker needs `worker.enabled: true`.
- The default JPEG quality is 88 (was 80).

Imports and construction:

- Framework parts live in `…/framework.js`, and `new FrameworkResizer()` builds them from the config.
- `new Resizer({ storage, media, locks?, tasks? })` replaces the 0.2 media store, lock provider and
  transport options.
- Driver files moved from `storage/` and `transports/` to `drivers/`.
- `resizeMediaSchemaFragment` and `resizeMediaPaths` moved from the main entry to
  `…/drivers/mongo.js` and `…/framework.js`. The main entry no longer exports internal helpers.
- `defaultFrameworkResizeConfig` moved to `…/framework.js` and holds image settings only.
- `@adaptivestone/framework` and `mongoose` are optional peers, and `sqs-consumer` is not used.
- `registerPipeline()`, `getPipeline()`, `runWaterfall()` and `runObservers()` are removed.
- Two Resizers with the same name throw `RESIZE_DUPLICATE_RESIZER`.
- The types `Framework…QueueConfig` are now `QueueConfig`, `DatabaseQueueConfig` and
  `SqsQueueConfig`.

Stored data:

- `original.storageRef` and `previews[].storageRef` replace `key` and `bucket`. The module does not
  read the old fields.
- Strict preview rows must declare `identity`, `origin` and `encodeSig`.
- Preview identity includes the Resizer and the pipeline. Old rows count as `default`.
- A preview made from another original or with other settings is outdated and is rendered again. So
  is every row written by 0.2.x.
- `ResizeTask` needs new fields, a claim index and a unique gate index. `requestKey` is gone.
- One task is active per Resizer, media, pipeline and queue. New sizes wait for it.

Behaviour:

- The original is never served, not even to its owner. `isOriginal` and `canServeOriginalPublicly`
  are removed. Use `storage.signedUrl()`.
- SVG is an input format only. It is stored privately and drawn in a child process.
- Private originals need their own place: `bucketPrivate` on S3, `privateRootDir` locally.
- `beforeSteps` take and return a `Raster`, and `variantSteps` run on the resized pixels.
- An animation keeps its frames only on a pipeline without steps.
- An original that cannot be decoded fails the task.
- The worker reads `original.format` to choose a decoder. Store its id, such as `jpeg`.
- `RESIZE_ORIGINAL_FORMAT_UNSUPPORTED` means that no decoder reads the bytes.
- `prewarm()` returns a result for every variant, not a count.
- An unregistered pipeline renders nothing, and a queue that is not served queues nothing.
- `ResizeError.retryable` decides whether a failed task is tried again.
- A task queue that cannot be used no longer stops reads. Only `verify()` and the worker reject.
- A worker serves the Resizers that exist when it starts. On a shared SQS queue it must serve all of
  them.
- A task's `leasedBy` is `<hostname>:<pid>`.
- `limits.inputPixels` limits only what a decoder reads. Workers hold raw pixels and need more memory.

Custom drivers:

- There are four contracts: `ResizeStorage`, `MediaStore`, `LockStore` and `TaskQueue`.
- `ResizeStorage.upload()` also receives `namespace` and `parentRef`.
- `MediaStore` must implement `replacePreviews`, and `appendPreviews` returns the rows it stored.
- `TaskQueue.add()` returns `added`, `in-flight` or `unconfirmed`.
- Locks have an owner: `acquire`, `extend` and `release` receive it.
- A custom model-shaped `MongoMediaModel`, and `findOneAndUpdate` middleware on the media model, must
  accept an update pipeline.

**Features**

- The framework is optional. `createResizer(config)` builds a Resizer from one object.
- `resizer.verify()` checks the setup at boot.
- `uploadOriginal()` stores and measures an original. `invalidate()` removes stored previews.
- Several Resizers and several queues, also on different backends, can share one worker.
- Metrics (`LogMetrics`, `NoopMetrics`), custom decoders, and custom drivers by name.
- A pipeline `version`: change it when a step's output changes.
- After a dead task, its media waits for `coordination.cooldownMs` before it is queued again.
- A stopped worker gives its task back.
- Public S3 objects are cached for a year.

**Fixes**

- `npm run cli ResizeWorker` loads the host's Resizers.
- `animated: true` works, and shortens an animation that is over the limits.
- A failing SQS task is dead-lettered, also with an older AWS SDK.
- `LocalFsStorage` keeps private files out of the public folder.
- `S3Storage.publicUrl` is correct with `forcePathStyle` and in China regions.
- Very long or thin SVG files render.

# 0.2.1

**Fixes**

- `ResizeWorker` works with the framework CLI's `getMongoConnectionName`.
- A media without an original fails at once with `ResizeNoOriginalError`, and reads queue nothing.
- A media with `original: null` keeps its stored previews.
- No public URL is made for a private S3 original.
- Identical active MongoDB requests create one task.

# 0.2.0

**Breaking changes**

- `generate` returns `{ created, failed }`. `created` holds only what this call made.
- `generate` throws `ResizeNoOriginalError` without an original, and `ResizeGenerateError` when every
  variant failed.
- `resolve` returns `output: undefined` when no `formatPublicUrls` hook gives a value.
- `enqueueMissing` is `false` by default without a transport.
- The `S3Storage` option `publicUrl` is now `publicBaseUrl`.

**Features**

- `LocalFsStorage` for tests, development and small hosts.
- Every error extends `ResizeError` and has a `code`. `ResizeError.isResizeError(err)` also works
  across copies of the package.
- `formatPictureUrls`, `isCatalogCovered`, `resizeMediaPaths` and `resize-scaffold --eager`.

# 0.1.0

First release: previews on demand, ahead of time or inline, with Mongo and SQS queues, S3 storage,
pipelines, hooks and `resize-scaffold`.
