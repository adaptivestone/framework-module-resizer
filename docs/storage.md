# Storage and media drivers

Read this page to write your own file storage or media store, or a media schema by hand. The contracts are abstract classes in `@adaptivestone/framework-module-resize/drivers.js`. Extend one, or pass any object of the same shape. To select a driver in a config file, see [Drivers by name](../README.md#drivers-by-name).

## Media fields

The module keeps its data in four fields of your document. `resizeMediaSchemaFragment` declares them. In a schema that you write by hand, declare all of them:

| Field | Type |
|---|---|
| `original` | `sourceRevision`, `format` and `contentType`: String. `size`, `width` and `height`: Number. `storageRef`: Mixed |
| `previews` | A list of `sourceRevision`, `generation`, `profileStamp`, `identity`, `resizer`, `pipeline`, `sizeKey`, `format`, `contentType`, `origin`, `encodeSig`: String. `actualWidth`, `actualHeight`, `bytes`: Number. `createdAt`: Date. `storageRef`: Mixed |
| `resizeGenerations` | Mixed, default `{}` |
| `resizeCleanup` | A list of `id`, `resizer`, `pipeline`: String. `notBefore`: Date. `ref`: Mixed |

Use `minimize: false`, or Mongoose removes empty objects. `verify()` checks the fields that the module cannot work without.

`original.sourceRevision` is new for every upload and every adoption. Save it with the rest of `original`. Previews of another revision are not served. If you change data that a pipeline step reads, call `invalidate()` for that media: the module cannot see such a change.

## A storage of your own

| Method | What it must do |
|---|---|
| `upload({ key, body, contentType, visibility, namespace?, parentRef? })` | Store the bytes and return the `storageRef`: plain JSON data that never changes for this object. `key` is a suggestion. When the module stores a preview, `parentRef` is the ref of its original, and an adopted original's ref was not made by your driver |
| `download(ref, { maxBytes }?)` | Return a `Buffer` or `Uint8Array` |
| `publicUrl(ref)` | Return the public URL. Synchronous, no network. Throw for a private object: `adoptOriginal()` uses this to find out whether an object is public |
| `signedUrl(ref, ttlSeconds)` | Optional. The module never calls it; your code does |
| `delete(ref)` | Optional. Delete the object. An object that is already gone is a success |
| `verify()` | Optional. Throw when the storage cannot work, for example when a package is missing. `resizer.verify()` runs it |

- `download()` rejects when it did not get the whole object. The module cannot always tell: a GIF that is cut off can still be decoded, with fewer frames.
- `download()` of a missing object rejects with `ResizeStorageError`, code `RESIZE_STORAGE_NOT_FOUND`.
- `download()` of an object over `maxBytes` rejects with `ResizeMediaError`, code `RESIZE_SOURCE_TOO_LARGE` and `retryable: false`, if you can know the size before you read it.
- Refuse a ref outside your own bucket or directory with a `ResizeSecurityError`. `adoptOriginal()` passes refs that the host built.
- Implement `delete()` only if every `upload()` creates a new object with a new ref. Otherwise a delete can remove a file that is in use.
- The storage is built synchronously, in a constructor or a `fromConfig`. Do not wait for anything there: connect on the first call.

```ts
import { ResizeStorage, type StorageUploadArgs } from '@adaptivestone/framework-module-resize/drivers.js';
import { ResizeSecurityError, ResizeStorageError } from '@adaptivestone/framework-module-resize/errors.js';

type Ref = { key: string; visibility: 'public' | 'private' };

export class MemoryStorage extends ResizeStorage {
  readonly #files = new Map<string, Buffer | Uint8Array>();

  async upload({ key, body, visibility }: StorageUploadArgs): Promise<Ref> {
    const ref = { key: `${crypto.randomUUID()}/${key}`, visibility };
    this.#files.set(ref.key, body);
    return ref;
  }
  async download(ref: Ref) {
    const body = this.#files.get(ref.key);
    if (!body) throw new ResizeStorageError(`no object ${ref.key}`, { code: 'RESIZE_STORAGE_NOT_FOUND' });
    return body;
  }
  publicUrl(ref: Ref) {
    if (ref.visibility !== 'public') throw new ResizeSecurityError('a private object has no public URL');
    return `https://cdn.example.com/${ref.key}`;
  }
  async delete(ref: Ref) {
    this.#files.delete(ref.key);
  }
}
```

## A media store of your own

| Method | What it must do |
|---|---|
| `loadMedia(mediaId)` | Return the document with `id`, `original`, all `previews` (`[]` when there are none) and `resizeGenerations`. Return `null` only when the document does not exist. Read from the primary database, not from a replica |
| `commit(args)` | Add new preview rows, in one atomic write |
| `invalidatePreviews(args)` | Remove preview rows and raise a counter, in one atomic write |
| `pendingCleanup(mediaId, resizer, now, limit)` | For `cleanup: true`, `drainCleanup()` and `revoke()`: return at most `limit` entries of `resizeCleanup` with `notBefore` at or before `now`. When there are more, do not return the same ones first every time, so that one bad entry cannot block the others |
| `acknowledgeCleanup(mediaId, ids)` | Remove these entries |
| `verify()` | Optional. Throw when the store cannot work |

`commit({ mediaId, expected, rows, backfillDims?, cleanup? })` checks, and writes only when all of this is true:

- `original.sourceRevision` equals `expected.sourceRevision`.
- The two counters in `resizeGenerations` equal `expected.resizerGeneration` and `expected.pipelineGeneration`. A missing counter is `0`.
- Every stored row with the `identity` of a new row is one of `expected.previews`, compared by `identity`, `origin` and `encodeSig`.

Then, in the same write, it replaces the rows with these identities, stores `backfillDims` as `original.width` and `original.height` if they are missing, and with `cleanup` adds the removed files to `resizeCleanup`. It returns:

| `status` | When | `stored`, `removed` |
|---|---|---|
| `committed` | Written | Every new row, and every row it replaced |
| `superseded` | A check failed | Both `[]` |
| `gone` | The document does not exist | Both `[]` |

Store each row complete and unchanged. The module does not read rows back to check this.

`invalidatePreviews({ mediaId, resizer, pipeline?, cleanup?, revoke? })` raises the counter by 1, also when there are no rows. It removes the rows of the pipeline, or of the whole Resizer without `pipeline`. It returns `status` (`committed` or `gone`) and `removed`. With `revoke: true` it also sets `notBefore` of the entries that are already in `resizeCleanup` for the same scope.

The names of the counters in `resizeGenerations` are fixed, because `read()` uses them too: the hex form of `["<resizer>"]` for the whole Resizer and of `["<resizer>","<pipeline>"]` for one pipeline.

This example keeps the module's four fields as JSON in one SQL row. `updateLocked()` is your helper: it opens a transaction, locks the row, calls the function with the media or `null`, saves the media and returns the result.

```ts
import {
  type LoadedMedia, type MediaCommit, type MediaCommitResult, type MediaInvalidation, MediaStore,
} from '@adaptivestone/framework-module-resize/drivers.js';
import type { Preview } from '@adaptivestone/framework-module-resize';
import { readMedia, updateLocked } from './db.ts';

const counter = (...names: string[]) => Buffer.from(JSON.stringify(names)).toString('hex');
const pair = (row: Pick<Preview, 'identity' | 'origin' | 'encodeSig'>) =>
  JSON.stringify([row.identity, row.origin, row.encodeSig]);

function retire(media: LoadedMedia, resizer: string, removed: Preview[], notBefore: Date) {
  media.resizeCleanup = [
    ...(media.resizeCleanup ?? []),
    ...removed.map((row) => ({
      id: crypto.randomUUID(), resizer, pipeline: row.pipeline, ref: row.storageRef, notBefore,
    })),
  ];
}

export class SqlMediaStore extends MediaStore {
  loadMedia(mediaId: string): Promise<LoadedMedia | null> {
    return readMedia(mediaId);
  }

  commit({ mediaId, expected, rows, backfillDims, cleanup }: MediaCommit): Promise<MediaCommitResult> {
    return updateLocked(mediaId, (media) => {
      if (!media) return { status: 'gone', stored: [], removed: [] };
      const { resizer, pipeline } = expected.scope;
      const generations = media.resizeGenerations ?? {};
      const identities = new Set(rows.map((row) => row.identity));
      const seen = new Set(expected.previews.map(pair));
      const removed = media.previews.filter((row) => identities.has(row.identity));
      if (
        !media.original ||
        media.original.sourceRevision !== expected.sourceRevision ||
        (generations[counter(resizer)] ?? 0) !== expected.resizerGeneration ||
        (generations[counter(resizer, pipeline)] ?? 0) !== expected.pipelineGeneration ||
        removed.some((row) => !seen.has(pair(row)))
      ) {
        return { status: 'superseded', stored: [], removed: [] };
      }
      media.previews = [...media.previews.filter((row) => !identities.has(row.identity)), ...rows];
      if (backfillDims && !(media.original.width && media.original.height)) {
        Object.assign(media.original, backfillDims);
      }
      if (cleanup) retire(media, resizer, removed, cleanup.notBefore);
      return { status: 'committed', stored: rows, removed };
    });
  }

  invalidatePreviews({ mediaId, resizer, pipeline, cleanup, revoke }: MediaInvalidation) {
    return updateLocked(mediaId, (media) => {
      if (!media) return { status: 'gone' as const, removed: [] };
      const inScope = (row: { resizer?: string; pipeline?: string }) =>
        row.resizer === resizer && (pipeline === undefined || row.pipeline === pipeline);
      const removed = media.previews.filter(inScope);
      const key = pipeline === undefined ? counter(resizer) : counter(resizer, pipeline);
      media.resizeGenerations = {
        ...media.resizeGenerations,
        [key]: (media.resizeGenerations?.[key] ?? 0) + 1,
      };
      media.previews = media.previews.filter((row) => !inScope(row));
      if (cleanup) {
        if (revoke) {
          for (const entry of (media.resizeCleanup ?? []).filter(inScope)) entry.notBefore = cleanup.notBefore;
        }
        retire(media, resizer, removed, cleanup.notBefore);
      }
      return { status: 'committed' as const, removed };
    });
  }

  async pendingCleanup(mediaId: string, resizer: string, now: Date, limit: number) {
    const due = ((await readMedia(mediaId))?.resizeCleanup ?? []).filter(
      (entry) => entry.resizer === resizer && new Date(entry.notBefore) <= now,
    );
    const start = Math.floor(Math.random() * due.length); // a failing entry must not block the rest
    return [...due.slice(start), ...due.slice(0, start)].slice(0, limit);
  }

  async acknowledgeCleanup(mediaId: string, ids: string[]) {
    await updateLocked(mediaId, (media) => {
      if (media) media.resizeCleanup = media.resizeCleanup?.filter((entry) => !ids.includes(entry.id));
    });
  }
}
```

## How deletion works

- With `cleanup: true`, the write that removes rows also adds their files to `resizeCleanup`, so a crash loses nothing. When a write is refused (`superseded` or `gone`), the module deletes its own new files at once.
- `drainCleanup()` first loads the document again, and keeps every file that a preview or the original still names. A failed delete stays in the list. Two calls at the same time are safe.
- With MongoDB, `notBefore` and the check use the clock of the database, unless you pass `now`.
- `drainCleanup()` empties the list whether `cleanup` is on or off.
