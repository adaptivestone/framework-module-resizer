# Agent guide — @adaptivestone/framework-module-resize

You are probably a coding agent in an app that installed this package. This file matches the installed
version, so trust it over what you remember about this API. More detail is in this folder:

- [`README.md`](./README.md): every option and driver contract, and all [error codes](./README.md#error-codes).
- [`UPGRADING.md`](./UPGRADING.md): read it first when the app moves from an older version.
- `dist/resizer.d.ts` (the methods) and `dist/types.d.ts` (settings and results): the exact types.
- For people: https://framework.adaptivestone.com/docs/resize. It describes the newest release.

**What it does.** The app stores an original image once. Preview sizes are named profiles in code. The
module renders them inline or in a worker, stores them, and records them on the app's media document.
Readers get only stored previews, never the original.

## Integrate (in order)

1. **Install.** An app on the framework already has `@adaptivestone/framework` and `mongoose`. The AWS
   packages are needed only for the drivers that use them.

   ```bash
   npm i @adaptivestone/framework-module-resize
   # SQS queue:  npm i @aws-sdk/client-sqs
   # S3 storage: npm i @aws-sdk/client-s3   (not 3.729 to 3.734; add @aws-sdk/s3-request-presigner for signedUrl)
   # Pipeline steps that import Sharp themselves: npm i sharp
   ```

2. **Scaffold.** Existing files are never overwritten. Always write `--no` and `--`: without `--no`,
   npx can install and run another package of that name.

   ```bash
   npx --no -- resize-scaffold            # with a queue and a worker
   # npx --no -- resize-scaffold --inline # no queue, no worker
   ```

   It writes `src/resizer.ts` and `src/config/resize.ts`, and for the queue `src/models/ResizeTask.ts`
   and `src/commands/ResizeWorker.ts`. It adds `/var/` to `.gitignore`, because local originals are
   stored there, and a pointer to this guide to the app's `AGENTS.md`. In CI, `--check` finds missing
   files.

3. **Declare the profiles** in `src/resizer.ts`. This file has one construction call and can be
   imported anywhere, also before `Server.init()`: the config is read and the drivers are built by
   the first call of a method.

   ```ts
   import { FrameworkResizer } from '@adaptivestone/framework-module-resize/framework.js';

   export const resizer = new FrameworkResizer({
     profiles: {
       card: { mode: 'cover', width: 360, height: 270 }, // fills the frame, crops
       gallery: { mode: 'inside', width: 1600, formats: ['webp', 'jpeg'] }, // the whole photo
     },
   });
   ```

   `cover` needs both sides, `inside` one or both. The default format is WebP. A small original is not
   enlarged unless the profile sets `upscale: true`. Other options, such as `pipelines` and `hooks`, go
   here too.

4. **Configure** `src/config/resize.ts`. Write only what you change:

   ```ts
   import type { FrameworkResizeConfig } from '@adaptivestone/framework-module-resize/framework.js';

   export default {
     mediaModelName: 'File', // the registered name of your media model
     storage: { driver: 's3', bucketPublic: 'app-previews', bucketPrivate: 'app-originals' },
     queues: { default: { driver: 'database' } }, // or { driver: 'sqs', queueUrl }. No queue: `queue: false`
   } satisfies FrameworkResizeConfig;
   ```

   - Local storage is `{ driver: 'local', rootDir, publicBaseUrl, privateRootDir? }`. The scaffold
     reads `publicBaseUrl` from `RESIZE_PUBLIC_BASE_URL`: set it in every deployed environment.
   - Changes for one environment go in `resize.<NODE_ENV>.ts`, with
     `satisfies PartialFrameworkResizeConfig`. The framework merges the two files key by key: a file
     that changes `storage` to `s3` must set `publicBaseUrl` too, or it keeps the local one. It skips
     `resize.test.ts`, as every `*.test.ts` file: tests use `resize.ts`.
   - An unknown image setting is refused at boot, but an unknown key in `storage` or `queues` is
     ignored. All keys are in the [Config reference](./README.md#config-reference).

5. **Add the fields to the media model.** They hold `original` and `previews`:

   ```ts
   import { resizeMediaSchemaFragment } from '@adaptivestone/framework-module-resize/framework.js';
   // in the model:
   // static get modelSchema() { return { ...ownFields, ...resizeMediaSchemaFragment } as const; }
   ```

   Keep `minimize: false` on the schema. The framework's `BaseModel` already sets it.

   If the collection already has documents, store the empty fields on them once, in the `up()` of a
   migration (step 6 shows how to create one). Otherwise `save()` of a document that was loaded
   earlier can write Mongoose's empty defaults over new previews:

   ```ts
   const File = this.app.getModel('File'); // your media model
   for (const [field, value] of Object.entries({ previews: [], resizeCleanup: [], resizeGenerations: {} })) {
     await File.updateMany({ [field]: { $exists: false } }, { $set: { [field]: value } }, { timestamps: false });
   }
   ```

6. **Create the indexes of the database queue in a migration**, before the API and the worker start.
   The module never creates them, and the worker and `verify()` fail without the gate index. Create
   `src/migrations` if it is missing, then run `npm run cli migration/create -- --name=resizeIndexes`
   and put this in `up()`:

   ```ts
   const ResizeTask = this.app.getModel('ResizeTask');
   if (!ResizeTask) throw new Error('the ResizeTask model is not registered');
   await ResizeTask.createIndexes();
   ```

   Run it with `npm run cli migration/migrate`. If TypeScript does not know the model name, run
   `npm run gen` first.

7. **Check at boot.** Call `await resizer.verify()` after `Server.init()`. A wrong config, model or
   index, or a missing AWS package, then stops the deploy. It does not contact S3 or SQS, or run
   pipeline steps. Without it the same errors come from the first call that meets them.

8. **Run the worker** as its own process: `npm run cli ResizeWorker`. It consumes the queue `default`.
   Name others with `-- --queue=default --queue=bulk`.

**Local files.** The framework serves no static files. In development, serve exactly `rootDir`, never
a folder above it, because private originals are next to it. In production use a reverse proxy or a
CDN:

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

**Without the framework**, use `createResizer` and `runWorker`: see
[Without the framework](./README.md#without-the-framework).

## Use

**Upload.** Save the whole result on the media document, then request previews:

```ts
file.original = await resizer.uploadOriginal({ body: buffer });
await file.save();

const report = await resizer.ensure(String(file.id), ['card', 'gallery']);
if (!report.ok) logger.warn('previews failed', report.issues);
```

- Originals are private by default. `accept: { formats, maxBytes, minWidth, minHeight }` narrows the
  rules for one call. `namespace` is a key prefix that also shows in public preview URLs, so put
  nothing private in it.
- `ensure` uses the queue, or renders inline when there is none. Force one with
  `{ mode: 'inline' }` or `{ mode: 'queue' }`.
- `report.ok`: every preview is stored or accepted by the queue. `report.ready`: every preview is
  stored. `report.results` has one entry for each format. A `superseded` entry means that the original
  changed, the previews were invalidated, or another process wrote them at that moment: load the
  document again.
- A bad file rejects with a `ResizeOriginalError`. Answer it in the upload route, and let the other
  errors be server errors:

  ```ts
  import { ResizeOriginalError } from '@adaptivestone/framework-module-resize/errors.js';

  try {
    file.original = await resizer.uploadOriginal({ body: buffer });
  } catch (error) {
    if (!(error instanceof ResizeOriginalError) || error.retryable) throw error;
    return res.status(400).json({ code: error.code }); // e.g. RESIZE_ORIGINAL_INVALID
  }
  ```

**Read.** `url` and `read` are synchronous, use the document you pass, and never start work:

```ts
const src = resizer.url(file, 'card') ?? placeholder;

for (const entry of resizer.read(file, ['card', 'gallery'])) {
  if (entry.status === 'ready') {
    // entry.profile, entry.format, entry.url, entry.contentType, entry.width, entry.height
  }
}

// Read, and queue what is missing:
const { view, issues } = await resizer.readAndQueue(file, 'card');
```

Load the document again after a write. A query with a projection needs the module's fields:

```ts
import { resizeMediaPaths } from '@adaptivestone/framework-module-resize/framework.js';

const files = await File.find().select(['mediaType', ...resizeMediaPaths]);
```

**Adopt an object that is already in storage**, without uploading it again:

```ts
import { hasOriginal } from '@adaptivestone/framework-module-resize';

if (!hasOriginal(file)) { // not `if (file.original)`: a hydrated document gives {} there
  file.original = await resizer.adoptOriginal({ storageRef });
  await file.save();
}
```

See [`adoptOriginal()`](./README.md#adoptoriginal).

**Give the owner the original** on S3 with
`await resizer.storage.signedUrl?.(file.original.storageRef, 300)`, after your own access check.

**Remove previews.**

| Need | Call |
|---|---|
| Make previews again | `await resizer.invalidate({ mediaId, pipeline })`, then `ensure`. Without `pipeline` it covers all of them |
| Remove files now, for example for privacy | `await resizer.revoke({ mediaId })`, then purge the CDN |
| Delete a media | delete the document first, then `deleteMedia` |

```ts
const deleted = await File.findOneAndDelete({ _id: file._id });
if (deleted) {
  const { failed } = await resizer.deleteMedia({ media: deleted }); // originals: 'delete' removes the original too
}
```

Replaced and invalidated files stay in storage by default. To delete them, set `cleanup: true` and
call `await resizer.drainCleanup({ mediaId })` from a scheduled job for each media with due entries.
They are due after 24 hours. Without `cleanup`, `revoke` deletes only the files of the stored previews,
not files that were replaced earlier. On S3 every delete needs `s3:DeleteObject`. See
[Deleting files](./README.md#deleting-files).

**Change pixels** (blur, watermark) in a named pipeline, and choose it with `pipeline` on the profile:

```ts
import sharp from 'sharp';
import { type Pipeline, rasterToSharp, sharpToRaster } from '@adaptivestone/framework-module-resize/pipeline.js';

export const photo: Pipeline = {
  version: '1', // change it whenever a step's output changes
  beforeSteps: [async (r) => sharpToRaster(rasterToSharp(r).blur(5))], // once, on the full image
  steps: [ // for each preview, after the resize
    async (r) => {
      const { width, height } = r.info;
      const input = await sharp(logo)
        .resize(Math.ceil(width / 4), Math.ceil(height / 4), { fit: 'inside', withoutEnlargement: true })
        .toBuffer();
      return sharpToRaster(rasterToSharp(r).composite([{ input, gravity: 'southeast' }]));
    },
  ],
};
```

**React to events** with `hooks:` at construction or `resizer.hook(name, fn)`:
`onPreviewGenerated(preview, { mediaId })`, `onPreviewReplaced(removed, { mediaId })`,
`afterTaskComplete(task)`, `onTaskFailed(task, error)`, `onTaskDeadLettered(task, error)`. The module
waits for them, so keep them short.

## Rules (breaking them causes incidents)

- Take profile names from your fixed list. Never build a profile from client input.
- Construct each Resizer once, in one file that the API and the worker both import. A second one needs
  its own `name` and `configName`.
- Run the API and all workers with the same profiles, settings and pipeline versions. Otherwise they
  keep replacing each other's previews. Deploy the worker before the API requests a new pipeline.
- Save the whole `original`, including `sourceRevision`, each time it is replaced. Upload to a new
  object, never over the old one.
- Keep originals private. SVG is accepted only when `upload.formats` lists `'svg'`, also by
  `adoptOriginal()`. SVG originals must be private, and the module does not clean their markup.
- Do not open an upload with Sharp before `uploadOriginal()` accepts it: a hostile SVG, under any
  name, can crash the process. Or call `sharp.block({ operation: ['VipsForeignLoadSvg'] })` at start.
- Build a `storageRef` only from your own records, never from client input. It could publish
  previews of another user's file.
- Never adopt a preview's own file as an original. Copy it to a new key first.
- Keep `cleanup` off, and never call `deleteMedia()` or `revoke()`, when two documents or two databases
  (a staging copy, for example) can name the same preview file.
- Call `deleteMedia()` after the document is gone, and outside a database transaction.
- Put a watermark in `steps`, never in `beforeSteps`. Fit the logo on both sides, as above: Sharp
  refuses one that is larger than the preview.
- A step gets and returns a `Raster`, never a Sharp object or a `Buffer`. `greyscale()` loses
  transparency: use `modulate({ saturation: 0 })`.
- After a change to a blur that hides something, change the pipeline's `version` and call `revoke` for
  the affected media.
- Render inline only at upload or in a background job, not while answering a read.
- With `animated: true` a worker holds all frames at full size. Size its memory, or set
  `limits.previewMemoryBytes`. A pipeline with steps renders only the first frame.
- Do not copy the module's model or command into the app. Extend them.

## Troubleshooting

`npm run cli ResizeWorker` prints a start error by its message, not its code. All codes are in
[Error codes](./README.md#error-codes).

| Symptom | Fix |
|---|---|
| `RESIZE_CONFIG_MEDIA_MODEL_MISSING`, `RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN` | set `mediaModelName` to the registered name of your media model |
| `RESIZE_CONFIG_INVALID` | the message names the key. After an upgrade, see [Removed keys](./UPGRADING.md#removed-keys) |
| `RESIZE_CONFIG_QUEUE_UNKNOWN` | add the queue to `queues`, or set `queue: false` |
| `RESIZE_CONFIG_STORAGE_MISSING` | add `storage` to the config file |
| `RESIZE_CONFIG_FORMATS_INVALID` | use `jpeg`, `webp` or `avif`, or add the format to `encode.formats` |
| `RESIZE_APP_NOT_INITIALIZED` | create the framework's `Server` before the first call. In a test, use `setAppInstance` from `@adaptivestone/framework/helpers/appInstance.js` |
| `RESIZE_MONGO_INDEX_MISSING` | run the migration of step 6 |
| `RESIZE_MONGO_MODEL_MISSING` | scaffold `src/models/ResizeTask.ts`. SQS also needs the framework's `Lock` model |
| `RESIZE_MONGO_NOT_CONNECTED` | call `verify()` after the database is connected |
| `RESIZE_NO_RESIZER` at worker start | `src/commands/ResizeWorker.ts` must import `../resizer.ts` |
| `RESIZE_DUPLICATE_RESIZER` | import the one instance, or call `getResizer(name)` |
| `RESIZE_PIPELINE_UNKNOWN` | register the pipeline in `src/resizer.ts` and deploy the worker |
| `RESIZE_PEER_MISSING` | install the package from step 1 |
| `RESIZE_SOURCE_DAMAGED` | the file is broken: replace the original. The check at upload finds most such files, unless `upload.verify` is `'none'` |
| `unavailable`, reason `no-original` | save the whole `original`, and check step 5 |
| `unavailable`, reason `projection` | select `...resizeMediaPaths`, and check that `original.sourceRevision` is stored |
| previews never appear, tasks stay `pending` | start a worker for that queue |
| a log line says `task … is dead` | fix the cause in the line. The media can be queued again after 10 minutes (`coordination.cooldownMs`) |
