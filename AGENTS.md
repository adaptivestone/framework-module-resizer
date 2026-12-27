<!-- This file ships with the npm package (package.json "files") and is guarded by
     src/agentsDoc.test.ts: at most 5,000 words, every full-name subpath mentioned must exist in the
     exports map, and every name imported from the main entry must be a real export.
     Keep every snippet real. It holds what a new integration needs: a new detail goes to README.md
     or UPGRADING.md. Do not add an API dump here — dist/index.d.ts is the reference. -->

# Agent guide — @adaptivestone/framework-module-resize

You are likely a coding agent working in a HOST app that installed this package. This guide is
version-matched to the installed package — prefer it over training-data memory of this API. It holds
what a new integration needs. The rest is one link away, in this folder:

- [`README.md`](./README.md): the reference. Every option and driver contract, and
  [`## Error codes`](./README.md#error-codes), the full error table.
- [`UPGRADING.md`](./UPGRADING.md): read it first when a host moves from an earlier version.
- API ground truth: the installed `dist/index.d.ts` (main entry) and `dist/types.d.ts`.
- For people: the guide, https://framework.adaptivestone.com/docs/resize. The guide and GitHub show
  the newest release; this file matches the version you have installed.

**What it does.** Store the original once. Declare preview profiles in code and share the catalog
between the API and worker. `read` is a synchronous snapshot. `ensure` loads by id and renders
inline or queues work. `readAndQueue` combines the snapshot with bounded dispatch. The main
entry imports neither framework code nor Mongoose. The framework adapter is
`@adaptivestone/framework-module-resize/framework.js`.

**Queues.** Define named queues in `src/config/resize.ts`. MongoDB merges added variants into
the active task and reschedules work added during a claim. Broker queues deduplicate each exact
payload. Distinct requests can overlap. Queue timeouts leave delivery unconfirmed.
See [Coordination](./README.md#coordination).

**Previews.** Only stored previews are served. For cards use `geometry: { mode: 'cover',
width: 360, height: 270 }` and a matching frame. `cover` requires both bounds. Use `inside` for the
whole photo in a gallery, with one or both bounds. Both preserve proportions. Enlargement is opt-in.
Read actual dimensions from the returned entries.
Use `storage.signedUrl(original.storageRef, ttlSeconds)` for an authorized owner when using S3.
Keep all SVG originals private.

## Integrate (in order)

1. Install. Every peer is OPTIONAL: a framework app already has `@adaptivestone/framework` and
   `mongoose`; the AWS SDKs are needed only for the drivers that use them. A missing one fails at
   your own import line when you import a driver subpath, or, for a driver selected in the config
   file, at first use or `verify()` with `RESIZE_PEER_MISSING`:

   ```bash
   npm i @adaptivestone/framework-module-resize
   # SQS task queue only: npm i @aws-sdk/client-sqs   (>= 3.572)
   # S3 storage only:     npm i @aws-sdk/client-s3   (>= 3.572, not 3.729 to 3.734; add @aws-sdk/s3-request-presigner only if you call signedUrl)
   ```

2. Scaffold the integration files (never overwrites existing files; `--force` to regenerate). Always
   this spelling: `--no` refuses to install a package of that name from the registry, and `--` hands
   the options to this command, not to npm.

   ```bash
   npx --no -- resize-scaffold            # emits ResizeTask + ResizeWorker
   # npx --no -- resize-scaffold --inline # no queue or worker
   # npx --no -- resize-scaffold --eject  # full editable ResizeTask model
   ```

   `--inline` emits `src/resizer.ts` + `src/config/resize.ts` (local storage, no queue). The default
   also emits `src/models/ResizeTask.ts` and `src/commands/ResizeWorker.ts`. It appends a
   pointer to this guide to the host's `AGENTS.md` (`--agents claude|print|skip` to redirect or
   suppress it) and, before it writes the config, `/var/` to the host's `.gitignore`, because the
   local storage keeps private originals under `./var`. Gate drift in CI with
   `npx --no -- resize-scaffold --check` (`--check --inline` for an inline-only host).

3. `src/resizer.ts` holds behaviour only — ONE construction call. It builds every part from the
   config file on first use:

   ```ts
   import { FrameworkResizer } from '@adaptivestone/framework-module-resize/framework.js';

   export const resizer = new FrameworkResizer({
     profiles: { thumb: { geometry: { mode: 'inside', width: 320 }, formats: ['webp'] } },
     pipelines: { default: {} },
   });
   ```

   Nothing is read from the framework until first use, so this file can be imported statically
   anywhere, even before `Server.init()`. Options win over the config: `storage`, `media`, `locks`,
   `tasks` (`false` disables background tasks), `coordination`, `logger`, `events`, `config`, `configName`,
   `queueName`, `name`, `decoders`, `engine`, `drivers`, `metrics`, `cleanup`; see
   [Drivers](./README.md#drivers). `decoders` and `engine` are passed in code in every process that
   renders or calls `verify()`. With `queues` on several backends, `resizer.tasks` is a
   `RoutingTaskQueue`: ask `carrierOf(resizer.tasks, name)` for a name's backend, and do not test
   `instanceof MongoTaskQueue`. A custom driver extends the exported abstract class (`ResizeStorage`,
   `MediaStore`, `LockStore`, `TaskQueue`) or is any object of the same shape, with no `app`
   parameter; a custom decoder extends `SourceDecoder`. Each contract is in the README. For profiles,
   custom media drivers implement [revisioned commits](./docs/0.6-storage.md).

   Without the framework: one config object and one call, `createResizer(config, { drivers })`
   from the main entry (or wire the parts by hand, see
   [Without the framework](./README.md#without-the-framework)):

   ```ts
   import mongoose from 'mongoose';
   import { createResizer } from '@adaptivestone/framework-module-resize';
   // First connect and run the index migration. Pass resizers: [resizer] to runWorker.
   // File is your media model; its schema spreads resizeMediaSchemaFragment (…/drivers/mongo.js).

   export const resizer = await createResizer({
     storage: { driver: 'local', rootDir: './var/media', publicBaseUrl: '/media' },
     database: { driver: 'mongo', connection: mongoose.connection, mediaModel: File },
     queues: { default: { driver: 'database' } }, // or { driver: 'sqs', queueUrl }
   }, { profiles: { thumb: { geometry: { mode: 'inside', width: 320 }, formats: ['webp'] } } });
   ```

4. Import `src/resizer.ts` wherever you need the Resizer. In Framework call `await getResizer().verify()` after
   `Server.init()` (or `startServer()`), so a bad config fails at boot. It sends no request to
   storage. Check bucket names and credentials separately. Synchronous `read` requires a ready
   instance. A failed initialization rejects the async call. Once ready, check per-format outcomes
   and keep the current view available when queue confirmation fails.

5. The scaffolded `src/config/resize.ts` spreads `defaultFrameworkResizeConfig` (the image settings)
   from `@adaptivestone/framework-module-resize/framework.js` and `satisfies FrameworkResizeConfig`.
   Set `mediaModelName: 'File'` (your host media model's name). It holds the Resizer's own sections:
   - `storage`: `{ driver: 'local', rootDir, publicBaseUrl, privateRootDir? }` or
     `{ driver: 's3', bucketPublic, bucketPrivate?, publicBaseUrl?, region?, endpoint?,
     forcePathStyle?, cacheControl? }` (credentials from the AWS chain). Local: the framework
     serves no static files, so serve exactly `rootDir`, never a parent, as below: `privateRootDir`
     sits beside it by default, and the module cannot detect that. The scaffold takes
     `publicBaseUrl` from `RESIZE_PUBLIC_BASE_URL`: set it in every deployed environment;
   - `queue`: the name of a `queues` entry, or `false` = inline-only generation.

   and the PROCESS-WIDE sections, read only from `src/config/resize.ts`:
   - `queues`: every queue, by name: `{ driver: 'database', …timing }` or
     `{ driver: 'sqs', queueUrl, deadLetterQueueUrl?, waitTimeSeconds?, region?, endpoint?, …timing }`,
     where timing is any of `leaseMs`, `retryBackoffMs`, `maxAttempts`, `idlePollMs`, `taskTimeoutMs`, `enqueueTimeoutMs`, `operationTimeoutMs`;
   - `coordination`: `{ gateTtlMs, cooldownMs }` (each `600000` by default);
   - `worker`: the worker process's `enabled` switch, Sharp tuning and `stopGraceMs`, the bound on a
     stop ([Stopping a worker](./README.md#stopping-a-worker)); `worker: { enabled: true }` is enough.

   Variant parallelism is the top-level `concurrency`. A second Resizer reads its own file:
   `new FrameworkResizer({ name: 'listings', configName: 'resizeListings' })`, which holds only that
   Resizer's own sections. Put environment-only changes in `resize.<NODE_ENV>.ts`, which writes
   `satisfies Partial<FrameworkResizeConfig>` (or `PartialFrameworkResizeConfig`, for nested keys left
   out). The framework merges it field by field, and the module merges the image settings over the
   package defaults (arrays and `encode.formats` replace): do not add a merge of your own. Every key
   is in the [Config reference](./README.md#config-reference).

   Local files in development, from the framework's own server; `/media` and `var/media` are the
   scaffold's `publicBaseUrl` path and `rootDir`. In production a reverse proxy or a CDN serves
   `rootDir`, never the API:

   ```ts
   // src/bootHttp.ts — pass it as new Server({ folders, bootHttp })
   import type { BootHttpHook } from '@adaptivestone/framework/server.js';

   const bootHttp: BootHttpHook = async (app) => {
     if (process.env['NODE_ENV'] === 'production') return; // a reverse proxy or a CDN serves these files
     const { default: express } = await import('express'); // npm i -D express
     app.httpServer?.express.use('/media', express.static('var/media', { dotfiles: 'ignore', index: false, immutable: true, maxAge: '1y' }));
   };
   export default bootHttp;
   ```

6. Ensure the media model carries `original` and `previews[]`. Spread the exported fragment instead
   of hand-writing those fields. It is exported by `…/framework.js` and `…/drivers/mongo.js`, not by
   the main entry:

   ```ts
   import { resizeMediaSchemaFragment } from '@adaptivestone/framework-module-resize/framework.js';
   // in the model:
   // static get modelSchema() { return { ...ownFields, ...resizeMediaSchemaFragment } as const; }
   ```

   Keep `minimize: false` on the media schema (already the Framework `BaseModel` default; direct
   Mongoose users pass `{ minimize: false }` to `new Schema`), or empty objects in `storageRef` values
   can disappear on save. A hand-written schema has its fields listed under
   `RESIZE_MONGO_MEDIA_MODEL_OUTDATED` in [Error codes](./README.md#error-codes). A loaded document,
   hydrated or lean, passes as `media` with no cast (`MediaInput`).

7. Prepare queue infrastructure outside the resizer runtime. The `ResizeTask` model declares its
   indexes (the framework's `Lock` model too, used only beside a task queue without `gatesByTask`,
   such as SQS). Create them in the host migration before requesting queued work or starting a
   worker. The module never repairs indexes.
   `verify()` and worker start reject with `RESIZE_MONGO_INDEX_MISSING` until the gate index exists.
   The worker runs on the framework CLI, which turns `autoIndex` off, so it builds none and waits for
   none: create them through a migration that runs before the API and the workers, or, on a new
   database only, let the API build them first. In a framework host,
   `npm run cli migration/create -- --name=resizeIndexes` writes one (create `src/migrations`
   first if it is missing); give its `up()`
   `const ResizeTask = this.app.getModel('ResizeTask'); if (!ResizeTask) throw new Error('the ResizeTask model is not registered'); await ResizeTask.createIndexes();`
   (it type-checks on framework 5.1 and later, from 5.2.2 once `npm run gen` lists the model) and
   run `npm run cli migration/migrate`. Never add index creation to HTTP bootstrap or the first
   enqueue. Upgrading: the order is in [`UPGRADING.md`](./UPGRADING.md).

8. Background generation: keep `queues: { default: { driver: 'database' } }` (or an SQS entry)
   and `queue: 'default'`, and set `worker: { enabled: true }` in `src/config/resize.ts`, then run
   the worker as its own process — `npm run cli ResizeWorker`
   (`npm run cli ResizeWorker -- --queue=bulk` consumes only `'bulk'`, and
   `npm run cli ResizeWorker -- --queue=default --queue=bulk` consumes both). The flag permits the
   command to run; it does not start a worker in the API. Inline generation needs no worker.

   Push delivery (preview): an SQS-triggered Lambda can run tasks instead of a worker process, with
   `createSqsHandler()` from `…/lambda.js`. It has not run on real AWS. Standard queues only; do not
   bundle it, and install Sharp for the function's architecture, or the import fails. Read the README
   [`Push delivery (preview)`](./README.md#push-delivery-preview) section first:
   `ReportBatchItemFailures` (without it failed tasks are lost silently), batch size 1, a function
   timeout well above the task's time, `maxReceiveCount` = `maxAttempts` + 2, the visibility timeout,
   `deadLetterQueueUrl`, the IAM permissions the managed role lacks, `MaximumConcurrency` rather than
   low reserved concurrency. Its troubleshooting table is there too.

## Use

Store an original (no model creation and no queue work; persist the returned value in the host):

```ts
const original = await getResizer().uploadOriginal({
  body: buffer,
  visibility: 'private',
  // Optional key prefix: namespace: 'avatars',
  // Optional, narrows upload.* for this call: accept: { formats: ['jpeg'], minWidth: 200 },
});
```

Input bytes are stored unchanged. Persist every original privately, then call `ensure`
the same way for raster and SVG. SVG is an input format only, rendered in a child
process, and a public SVG upload is rejected. Persist `original.storageRef` and
`previews[].storageRef` through the host media schema. Previews inherit a `namespace`, so it appears
in their public URLs: put nothing in it you would not publish, such as a user id.

Put an object you already hold on the module, without uploading it again:

```ts
import { getResizer, hasOriginal } from '@adaptivestone/framework-module-resize';

if (!hasOriginal(doc)) {
  doc.original = await getResizer().adoptOriginal({ storageRef });
  await doc.save();
}
```

`hasOriginal(doc)` is the test, never `if (doc.original)`: a hydrated document reads a never-set
`original` as `{}`. `adoptOriginal` measures the object and returns the `Original` to save; it writes
and queues nothing. Build the ref from your own records. Save it once and never change it: a changed
ref regenerates that media's previews. Its limits and refusals are in
[`adoptOriginal()`](./README.md#adoptoriginal); the guide's how-to is
https://framework.adaptivestone.com/docs/resize#adopting

**Use profiles.** Import the verified instance to preserve TypeScript name checks.

```ts
import { formatPictureUrls } from '@adaptivestone/framework-module-resize';

const id = String(fileDoc.id);
const picture = formatPictureUrls(resizer.read(fileDoc, ['thumb']), { id });
const { view, demand } = await resizer.readAndQueue(fileDoc, ['thumb']);
const queued = await resizer.ensure(id, ['thumb'], { mode: 'queue' });
const inline = await resizer.ensure(id, ['thumb'], { mode: 'inline' });
```

These are alternative workflows. Synchronous reads return ready, stale, missing or unavailable
per format. Stale delivery is opt-in for a quality-only change. Commands load by ID and report
each variant. Check failures and unconfirmed deliveries. Reload after a write. Persist the whole
original, including its new `sourceRevision`, on every replacement. Use the same profiles and
versioned steps in each process. See [Profiles](./README.md#profiles).

**Errors.** Setup and invalid profile selection can throw a `ResizeError`. Check `error.code` and
`error.retryable`. Inline failures and queue failures can also appear as individual results.
`accepted` confirms a task, `alreadyReady` confirms a stored preview, and `superseded` tells you
to discard that attempt and reload. Use `ResizeError.isResizeError(error)` across package copies.

Listing queries:

```ts
import { resizeMediaPaths } from '@adaptivestone/framework-module-resize/framework.js';
File.find().select(['mediaType', ...resizeMediaPaths]);
```

To retire previews call `await resizer.invalidate({ mediaId: id, pipeline: 'default' })`.
Omit pipeline for every pipeline. This fences work even when the list was empty. With revisioned
storage and cleanup enabled, retired files are eligible after 24 hours by default. Schedule
`await resizer.drainCleanup({ mediaId: id })` for due records. For urgent removal call
`await resizer.revoke({ mediaId: id })` and purge the CDN.

Delete a media's files after its document, with the document `findOneAndDelete()` returns: it holds
every row stored up to the delete. A host that cannot (another store, a custom `MediaStore`) passes
the copy it loaded before ([Operations](./README.md#operations), **Deleting a media**):

```ts
const deleted = await File.findOneAndDelete({ _id: fileDoc._id }); // the document first, as stored
if (deleted) {
  const { failed } = await getResizer().deleteMedia({ media: deleted }); // originals: 'delete' removes the original too
}
```

Hooks are typed — register at construction (`hooks:`) or later via `getResizer().hook(name, fn)`.
The two preview observers also run for inline generation. Available hooks are `onPreviewGenerated`,
`onPreviewReplaced`, `afterTaskComplete`, `onTaskFailed`, `onTaskDeadLettered`. Use `HookName` and
`HookSignatures` for typed handlers. Keep observers short because the module awaits them. The
revisioned store schedules cleanup before `onPreviewReplaced`. Keep a sweep
for abandoned uploads. See [Deleting files](./README.md#deleting-files).

Pipelines: `beforeSteps` run once on the decoded first frame, and `steps` once per variant
on that size's pixels, after the resize and before the encode; both take a `Raster` and return a
`Raster`. A variantStep reads the preview's size from `raster.info` and owns its copy of the pixels.
A step's `meta.signal` aborts at a worker stop, never at a timeout, and is absent in inline `ensure()`
and under push delivery. An optional pipeline `version` (string) is part of each preview row's
`encodeSig`: bump it when a step's output changes, and the pipeline's stored previews are
regenerated by the next command or read-and-queue call. A version change hides old profile output.
For a blur or redaction, set `serveStale: false` on the pipeline too. See
[Changing what a pipeline removes](./README.md#changing-what-a-pipeline-removes).

```ts
import { rasterToSharp, sharpToRaster } from '@adaptivestone/framework-module-resize';
// beforeSteps: [async (r) => sharpToRaster(rasterToSharp(r).blur(5))]
```

Metrics: by default a `LogMetrics` writes one summary `info` line per window and one line per task
outcome. `new FrameworkResizer({ metrics: new NoopMetrics() })` turns that off; task failures are
still logged. See [Metrics](./README.md#metrics).

## Rules (violations cause real incidents)

- Select names from a fixed profile catalog. Never create profiles from client input.
- Construct each Resizer ONCE, at one construction site, with `new FrameworkResizer`. Most
  hosts need one (`getResizer()`); for more, give each a `name` (`getResizer('listings')`). The same
  name twice throws in Framework. Pass isolated factory instances explicitly to `runWorker`.
- Steps and observers receive their typed metadata and event arguments. Persist per-media data
  on the document and treat `meta.media` as read-only.
- Watermarks belong in `steps`, never in `beforeSteps` (baked once onto the original, a
  watermark scales away to unreadable on small variants). Fit the logo on both sides: Sharp refuses
  an overlay larger than the preview on either side, so one scaled by `r.info.width` alone fails on a
  banner. `withoutEnlargement` keeps a smaller logo at its own size:

  ```ts
  async (r) => {
    const { width, height } = r.info;
    const input = await sharp(logo)
      .resize(Math.ceil(width / 4), Math.ceil(height / 4), { fit: 'inside', withoutEnlargement: true })
      .toBuffer();
    return sharpToRaster(rasterToSharp(r).composite([{ input, gravity: 'southeast' }]));
  };
  ```

- A step receives and returns a one-frame `Raster`, never a Sharp object or a `Buffer`; wrap Sharp
  work with `rasterToSharp` / `sharpToRaster`. Three things go wrong with no error: `greyscale()` on a
  transparent source loses alpha, and a JPEG then shows black there (use
  `modulate({ saturation: 0 })`), `toColourspace('b-w')` stays in colour, and metadata calls in a step
  do nothing. Sharp work outside `rasterToSharp` has no time limit: see **Pipelines** in the
  [Config reference](./README.md#config-reference).
- A pipeline with steps renders the first frame of an animation only. For an SVG source a
  `beforeStep` can get pixels larger than the source, so multiply coordinates stored in the source's
  units by `meta.scale`.
- Register every pipeline in `src/resizer.ts`, so the API and the worker both have it
  (`resizer.hasPipeline(name)` checks). An unknown pipeline serves nothing. When you add or rename a pipeline, deploy
  the worker before the API requests it, and the indexes before both.
- The API and the workers must run the same image settings and pipeline versions: two worker versions
  with different settings re-make each other's rows. Deploy every worker at once, or change the
  settings only after the old workers have stopped.
- Each profile's `formats` controls generated outputs, `upload.formats` accepted originals, and `encode.formats[id]`
  is passed to the engine. Every profile format needs an `encode.formats` key. The top-level
  `formats` setting has been removed. `encode.sharpen.inside` defaults to `false`.
  `original.format` should be the decoder's id (`jpeg`, not `jpg` or a MIME type), as
  `uploadOriginal()` returns it.
- Use `read` for DTOs and `readAndQueue` to request missing previews. Render inline only on upload or
  in a background job.
- The scaffolded model/command shims re-use the package: do not vendor or fork them. Extending the
  command is allowed, for a host check before `super.run()` (see
  [Operations](./README.md#checking-a-host-precondition-at-worker-start)). The command must keep its
  `import '../resizer.ts'`.
- Keep originals private. SVG originals must stay private, and the module does not sanitize SVG
  markup. Serve generated previews to readers.
- On its own, the module deletes only preview files: those of the rows its writes remove, and its
  own uploads, once a fresh read shows no row names them (`cleanup: false` keeps them). Call `deleteMedia()` only after the document is gone. Include pending
  `resizeCleanup` entries in the deletion snapshot. A host where two documents can name the same preview file (it copies
  `previews` between them, or old or imported data does) sets `cleanup: false` and never calls
  `deleteMedia()`, and so does a second database that names the same files (a staging copy of
  production on its bucket), unless it gets storage of its own. Never adopt a preview's own file as
  an original: copy it to a new key and adopt the copy.
- A `storageRef` you write or pass to `adoptOriginal` comes from the host's own records, never from
  a client's input: within the two configured buckets it would publish previews of someone else's
  object.

## Troubleshooting

The first things a new integration meets. Every other code is in
[`## Error codes`](./README.md#error-codes), other symptoms in
[Symptoms without a code](./README.md#symptoms-without-a-code), and what an upgrade changes in
[`UPGRADING.md`](./UPGRADING.md). `npm run cli ResizeWorker` prints a start error as its stack: the
message, not the code, so find its row by the message's words.

| Symptom | Cause → fix |
|---|---|
| ``resize config: `mediaModelName` is required``, `RESIZE_CONFIG_MEDIA_MODEL_MISSING`, or `RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN` | set `mediaModelName` in the host `src/config/resize.ts` (or the `configName` file named in the message) to your media model's registered name: the scaffold guesses `'File'`. `…_MISSING` is thrown when the file is read, so every call fails, `uploadOriginal()` too. `…_UNKNOWN` comes from `verify()`, worker start and the first call in the API that uses the model, such as inline `ensure()`; `uploadOriginal()` still succeeds |
| `RESIZE_APP_NOT_INITIALIZED` | a `FrameworkResizer` read the framework app before the `Server` was constructed — construct the Server before the first call (importing `src/resizer.ts` earlier is fine); in tests, install a fake app with `setAppInstance` from `@adaptivestone/framework/helpers/appInstance.js` |
| `RESIZE_CONFIG_QUEUE_UNKNOWN` on first use or from `verify()` | the Resizer's queue name is not an entry of `queues` in `src/config/resize.ts` — add `queues.<name>`, set `queue`/`queueName` to a defined name, or `queue: false` (`tasks: false` when the name came from the option) for inline-only generation |
| `RESIZE_CONFIG_STORAGE_MISSING` | add `storage: { driver: 'local', … }` (or `'s3'`) to the config named in the message, or pass `storage` to `new FrameworkResizer()` |
| `RESIZE_CONFIG_INVALID` | the config is malformed, and the message names the part — fix it. `engine` and `decoders` keys in a config are refused: each is an option, in code |
| `RESIZE_NOT_READY` | host code read `resizer.storage` / `media` / `locks` / `tasks` or a config-file `resizer.queueName` before the Resizer loaded them — `await resizer.ready()` first (the Resizer's methods do this themselves) |
| `RESIZE_MONGO_INDEX_MISSING` from `verify()` or at worker start | the `ResizeTask` collection has no gate index, unique on `{ resizer: 1, fileId: 1, pipeline: 1, queue: 1 }` with `partialFilterExpression: { active: true }` — create it through your migration (e.g. `ResizeTask.createIndexes()`), before the worker starts |
| `RESIZE_MONGO_MODEL_MISSING` from `verify()` or at worker start | a model does not resolve (`… model is not registered`): the `ResizeTask` model (scaffold `src/models/ResizeTask.ts`), or the framework's `Lock`, needed only beside a task queue without `gatesByTask` |
| `RESIZE_MONGO_NOT_CONNECTED` from `verify()` or at worker start | call `verify()` after the connection has opened (after `Server.init()` in a framework host) |
| `RESIZE_PIPELINE_UNKNOWN` | the pipeline is not registered in that process — register it in `src/resizer.ts`; deploy the worker before the API requests a new or renamed pipeline |
| `RESIZE_PIPELINE_STEP_INVALID` | a step resolved with something that is not a one-frame `Raster` — return `{ data, info }`, or `sharpToRaster(…)` from a Sharp chain |
| `missing encode.formats entry`, `RESIZE_CONFIG_FORMATS_INVALID` | use an id the defaults hold, such as `jpeg`, or add `encode.formats.<id>` |
| `ERR_MODULE_NOT_FOUND: @aws-sdk/...` at your driver import, or `RESIZE_PEER_MISSING` | optional peer not installed — install the packages named, see step 1 |
| `a Resizer named '…' already exists`, `RESIZE_DUPLICATE_RESIZER` | each name is constructed once per process — import the single construction site; elsewhere `getResizer(name)`. A test runner that evaluates `src/resizer.ts` twice: [reuse the first](./README.md#tests-that-evaluate-srcresizerts-twice) |
| `RESIZE_NO_RESIZER` at worker start | `src/commands/ResizeWorker.ts` does not import `../resizer.ts` — delete it and re-run `npx --no -- resize-scaffold` |
| `RESIZE_SOURCE_DAMAGED` | the source is cut or unreadable: dead-lettered on its first delivery, since no retry can help — replace the original. Damage the module does not classify is the retryable `RESIZE_SOURCE_DECODE_FAILED` |
| `unavailable` with reason `projection` | Include `resizeMediaPaths` and persist `original.sourceRevision`. |
| `unavailable` with reason `no-original` though `uploadOriginal()` succeeded | Save the complete original on your media document. Check `resizeMediaSchemaFragment` and the projection, then run `verify()`. |
| `resize worker: task … is dead (…)` at `error` | the line holds the code, the reason and the cause — fix the cause first; the next read after `coordination.cooldownMs` queues the media again |
| a variant stays missing for ~10 min after its task was dead-lettered | `coordination.cooldownMs` (default 600000): the dead task holds the gate until the cooldown ends — fix the cause in the logs first |
| tasks stay `pending` on one queue | no worker consumes that queue — start `npm run cli ResizeWorker -- --queue=<name>` |
| previews never appear | the worker process isn't running, or `worker.enabled` is `false` in that process (it logs a `warn`, and the command resolves `false`) |
| `unavailable` with reason `url` | Check `storage.publicUrl` and the stored preview reference. |
