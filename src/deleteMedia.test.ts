// resizer.deleteMedia: deleting the files of a media whose document the host already deleted — this
// Resizer's previews, each once, and the original only on request — after one loadMedia finds the
// document gone. Fakes for storage and media; no sharp work, no task queue.
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import type { LoadedMedia } from './contracts/media.ts';
import { ResizeMediaError, ResizeSetupError } from './errors.ts';
import { Resizer, resetResizerForTests } from './resizer.ts';
import { fakeMedia, memoryStorage } from './testHelpers/fakes.ts';
import type { MediaLike, Preview, ResizeLogger } from './types.d.ts';

afterEach(resetResizerForTests);

/** A stored row of `scope`, its file under `key`. */
function row(
  key: string,
  scope: { resizer: string; pipeline: string },
  sizeKey = '16x16',
): Preview {
  return {
    storageRef: { key },
    ...scope,
    sizeKey,
    format: 'webp',
    contentType: 'image/webp',
  };
}

// The copy the host loaded before it deleted the document: p1 and p2 of this Resizer (default/default
// and default/avatar), q1 of another Resizer, and p1 again under another size key.
const copy = (): LoadedMedia => ({
  id: 'm1',
  original: { storageRef: { key: 'o' }, format: 'png' },
  previews: [
    row('p1', { resizer: 'default', pipeline: 'default' }),
    row('p2', { resizer: 'default', pipeline: 'avatar' }),
    row('q1', { resizer: 'other', pipeline: 'default' }),
    row('p1', { resizer: 'default', pipeline: 'default' }, '32x32'),
  ],
});

/**
 * A Resizer (named `name`, default 'default') over a storage holding o, p1, p2 and q1, a media
 * store whose load is `load`, and a logger that keeps every `warn` line in `warns`.
 */
function world(
  opts: {
    load?: (mediaId: string) => Promise<LoadedMedia | null>;
    withDelete?: boolean;
    name?: string;
    cleanup?: boolean;
  } = {},
) {
  const memory = memoryStorage({ withDelete: opts.withDelete ?? true });
  for (const key of ['o', 'p1', 'p2', 'q1']) {
    memory.files.set(key, Buffer.from(key));
  }
  const load = mock.fn(opts.load ?? (async () => null));
  const warns: string[] = [];
  const logger: ResizeLogger = {
    info() {},
    warn: (message) => void warns.push(String(message)),
    error() {},
  };
  const r = new Resizer({
    ...(opts.name === undefined ? {} : { name: opts.name }),
    ...(opts.cleanup === undefined ? {} : { cleanup: opts.cleanup }),
    logger,
    storage: memory.storage,
    media: fakeMedia({ load }),
  });
  return { ...memory, load, r, warns };
}

const fileKeys = (files: Map<string, Buffer>) => [...files.keys()].sort();

test('a media whose document still exists throws RESIZE_MEDIA_STILL_EXISTS and deletes nothing', async () => {
  const { r, deleted, files } = world({ load: async () => copy() });

  await assert.rejects(r.deleteMedia({ media: copy() }), (err: unknown) => {
    assert.ok(err instanceof ResizeMediaError);
    assert.equal(err.code, 'RESIZE_MEDIA_STILL_EXISTS');
    assert.equal(err.mediaId, 'm1');
    assert.equal(err.retryable, true);
    return true;
  });
  assert.deepEqual(deleted, []);
  assert.deepEqual(fileKeys(files), ['o', 'p1', 'p2', 'q1']);
});

test('a load that rejects rejects deleteMedia with that error and deletes nothing', async () => {
  const down = new Error('the database is down');
  const { r, deleted } = world({
    load: async () => {
      throw down;
    },
  });

  await assert.rejects(r.deleteMedia({ media: copy() }), (err) => err === down);
  assert.deepEqual(deleted, []);
});

test("'retain' (the default) deletes this Resizer's previews once each and keeps the original and other Resizers' files", async () => {
  const { r, deleted, files, load } = world();

  const result = await r.deleteMedia({ media: copy() });

  assert.deepEqual(result, {
    deleted: [{ key: 'p1' }, { key: 'p2' }],
    failed: [],
  });
  assert.deepEqual(deleted, ['p1', 'p2']);
  assert.deepEqual(fileKeys(files), ['o', 'q1']);
  assert.deepEqual(
    load.mock.calls.map((call) => call.arguments),
    [['m1']],
  );
});

test("'delete' deletes the original too", async () => {
  const { r, files } = world();

  const result = await r.deleteMedia({ media: copy(), originals: 'delete' });

  assert.deepEqual(result, {
    deleted: [{ key: 'p1' }, { key: 'p2' }, { key: 'o' }],
    failed: [],
  });
  assert.deepEqual(fileKeys(files), ['q1']);
});

test('any other value of `originals` is refused before anything is deleted: the original would stay unseen', async () => {
  const { r, deleted, load } = world();
  for (const originals of ['Delete', true, null]) {
    await assert.rejects(
      r.deleteMedia({ media: copy(), originals: originals as 'delete' }),
      {
        code: 'RESIZE_SETUP',
        retryable: false,
        message: "resize deleteMedia: originals must be 'retain' or 'delete'",
      },
    );
  }
  assert.deepEqual(deleted, []);
  assert.equal(load.mock.callCount(), 0);
});

test('a failed delete is returned with its error; the others are still deleted', async () => {
  const { r, storage, files } = world();
  const denied = new Error('access denied');
  const remove = storage.delete?.bind(storage);
  storage.delete = async (ref) => {
    if ((ref as { key: string }).key === 'p1') {
      throw denied;
    }
    await remove?.(ref);
  };

  const result = await r.deleteMedia({ media: copy() });

  assert.deepEqual(result, {
    deleted: [{ key: 'p2' }],
    failed: [{ ref: { key: 'p1' }, error: denied }],
  });
  assert.deepEqual(fileKeys(files), ['o', 'p1', 'q1']);
});

test('a copy with previews: null and original: null deletes nothing and throws nothing', async () => {
  const { r, deleted } = world();
  const lean = { id: 'm1', previews: null, original: null };

  const result = await r.deleteMedia({ media: lean, originals: 'delete' });

  assert.deepEqual(result, { deleted: [], failed: [] });
  assert.deepEqual(deleted, []);
});

test("a lean copy whose row fields are null deletes that row as the default Resizer's, and throws nothing", async () => {
  const { r, files } = world();
  files.set('p', Buffer.from('p'));
  const copy = {
    _id: { toString: () => 'm1' },
    original: {
      storageRef: { key: 'o' },
      width: null,
      height: null,
      format: null,
      size: null,
    },
    previews: [
      {
        storageRef: { key: 'p' },
        resizer: null,
        pipeline: null,
        identity: null,
        sizeKey: null,
        format: null,
        contentType: null,
        filters: null,
        fit: null,
        origin: null,
        encodeSig: null,
      },
      { storageRef: null }, // skipped, like any row without a storageRef
    ],
  };

  const kept = await r.deleteMedia({ media: copy });

  assert.deepEqual(kept, { deleted: [{ key: 'p' }], failed: [] });
  assert.ok(files.has('o'));
  assert.ok(!files.has('p'));
  const removed = await r.deleteMedia({
    media: { ...copy, previews: [] },
    originals: 'delete',
  });
  assert.deepEqual(removed, { deleted: [{ key: 'o' }], failed: [] });
  assert.ok(!files.has('o'));
});

test('a storage without delete throws RESIZE_STORAGE_DELETE_MISSING before any load', async () => {
  const { r, load, files } = world({ withDelete: false });

  await assert.rejects(r.deleteMedia({ media: copy() }), (err: unknown) => {
    assert.ok(err instanceof ResizeSetupError);
    assert.equal(err.code, 'RESIZE_STORAGE_DELETE_MISSING');
    assert.equal(err.retryable, false);
    return true;
  });
  assert.equal(load.mock.callCount(), 0);
  assert.deepEqual(fileKeys(files), ['o', 'p1', 'p2', 'q1']);
});

const DEFAULT = { resizer: 'default', pipeline: 'default' };

// A preview row of this Resizer that names the original's own file (keys in another order), and p1.
const sharingOriginal = (): MediaLike => ({
  id: 'm1',
  original: { storageRef: { bucket: 'b', key: 'o' }, format: 'png' },
  previews: [
    { ...row('o', DEFAULT), storageRef: { key: 'o', bucket: 'b' } },
    row('p1', DEFAULT, '32x32'),
  ],
});

test("'retain' never deletes the original through a preview row that names its ref, and logs nothing", async () => {
  const { r, deleted, files, warns } = world();

  const result = await r.deleteMedia({ media: sharingOriginal() });

  assert.deepEqual(result, { deleted: [{ key: 'p1' }], failed: [] });
  assert.deepEqual(deleted, ['p1']);
  assert.ok(files.has('o'));
  // The retained original is not doubt.
  assert.deepEqual(warns, []);
});

test("'retain' keeps the original's file when a preview row names it with a namespace added", async () => {
  const { r, deleted, files, warns } = world();

  const result = await r.deleteMedia({
    media: {
      id: 'm1',
      original: { storageRef: { key: 'o' }, format: 'png' },
      previews: [
        { ...row('o', DEFAULT), storageRef: { key: 'o', namespace: 'n' } },
        row('p1', DEFAULT, '32x32'),
      ],
    },
  });

  assert.deepEqual(result, { deleted: [{ key: 'p1' }], failed: [] });
  assert.deepEqual(deleted, ['p1']);
  assert.ok(files.has('o'));
  assert.deepEqual(warns, []);
});

test("'delete' deletes an original that a preview row also names, once", async () => {
  const { r, deleted, files } = world();

  const result = await r.deleteMedia({
    media: sharingOriginal(),
    originals: 'delete',
  });

  assert.deepEqual(result, {
    deleted: [{ key: 'o', bucket: 'b' }, { key: 'p1' }],
    failed: [],
  });
  assert.deepEqual(deleted, ['o', 'p1']);
  assert.equal(files.has('o'), false);
});

test("'retain' keeps, and logs, a preview file whose ref cannot be compared with the original's", async () => {
  // A preview ref that cannot be encoded as JSON (a bigint) may name the original: kept.
  const own = world();
  const preview = await own.r.deleteMedia({
    media: {
      id: 'm1',
      original: { storageRef: { key: 'o' } },
      previews: [
        { ...row('o', DEFAULT), storageRef: { key: 'o', n: 1n } },
        row('p1', DEFAULT),
      ],
    },
  });
  assert.deepEqual(preview, { deleted: [{ key: 'p1' }], failed: [] });
  assert.deepEqual(own.deleted, ['p1']);
  assert.equal(own.warns.length, 1);
  assert.match(own.warns[0], /1 preview file\(s\) of media m1 are kept/);
  resetResizerForTests();

  // An original ref that cannot be encoded: no preview can be told apart from it, so all are kept.
  // Two rows that name one file count as one file.
  const original = world();
  const kept = await original.r.deleteMedia({
    media: {
      id: 'm1',
      original: { storageRef: { key: 'o', n: 1n } },
      previews: [row('p1', DEFAULT), row('p1', DEFAULT, '32x32')],
    },
  });
  assert.deepEqual(kept, { deleted: [], failed: [] });
  assert.deepEqual(original.deleted, []);
  assert.equal(original.warns.length, 1);
  assert.match(original.warns[0], /1 preview file\(s\) of media m1 are kept/);
  assert.equal(original.warns[0].match(/"p1"/g)?.length, 1);
});

test('a null row in previews is skipped; the other rows are deleted', async () => {
  const { r } = world();
  const media = {
    ...copy(),
    previews: [null, ...(copy().previews ?? [])],
  } as unknown as MediaLike;

  const result = await r.deleteMedia({ media });

  assert.deepEqual(result, {
    deleted: [{ key: 'p1' }, { key: 'p2' }],
    failed: [],
  });
});

test("a Resizer named 'other' deletes only its own row q1, and leaves a row stored without `resizer`", async () => {
  const { r, deleted } = world({ name: 'other' });
  const { resizer: _resizer, ...legacy } = row('p2', DEFAULT);
  const media = copy();
  media.previews?.push(legacy as Preview);

  const result = await r.deleteMedia({ media });

  assert.deepEqual(result, { deleted: [{ key: 'q1' }], failed: [] });
  assert.deepEqual(deleted, ['q1']);
});

test('a row without a storageRef is skipped, and the default Resizer deletes a row stored without `resizer`', async () => {
  const { r, deleted } = world();
  const { storageRef: _storageRef, ...noRef } = row('p2', DEFAULT);
  const { resizer: _resizer, ...legacy } = row('p1', DEFAULT);

  const result = await r.deleteMedia({
    media: { id: 'm1', previews: [noRef, legacy] as unknown as Preview[] },
  });

  assert.deepEqual(result, { deleted: [{ key: 'p1' }], failed: [] });
  assert.deepEqual(deleted, ['p1']);
});

test('cleanup: false does not stop deleteMedia(), an explicit call', async () => {
  const { r, deleted } = world({ cleanup: false });

  const result = await r.deleteMedia({ media: copy() });

  assert.deepEqual(result, {
    deleted: [{ key: 'p1' }, { key: 'p2' }],
    failed: [],
  });
  assert.deepEqual(deleted, ['p1', 'p2']);
});

test('malformed cleanup snapshots fail before any file is deleted', async () => {
  const { r, deleted } = world();
  for (const resizeCleanup of [
    {},
    [null],
    [{ ref: 'x' }],
    [{ resizer: 'default' }],
  ]) {
    await assert.rejects(
      r.deleteMedia({
        media: { ...copy(), resizeCleanup },
        originals: 'delete',
      }),
      { code: 'RESIZE_MEDIA_CLEANUP_INVALID', mediaId: 'm1', retryable: false },
    );
  }
  assert.deepEqual(deleted, []);
});
