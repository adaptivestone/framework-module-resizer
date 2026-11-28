// resizer.deleteMedia: deleting the files of a media whose document the host already deleted — this
// Resizer's previews, each once, and the original only on request — after one loadMedia finds the
// document gone. Fakes for storage and media; no sharp work, no task queue.
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { ResizeMediaError, ResizeSetupError } from './errors.ts';
import { Resizer, resetResizerForTests } from './resizer.ts';
import { fakeMedia, memoryStorage, silentLogger } from './testHelpers/fakes.ts';
import type { MediaLike, Preview } from './types.d.ts';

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
const copy = (): MediaLike => ({
  id: 'm1',
  original: { storageRef: { key: 'o' }, format: 'png' },
  previews: [
    row('p1', { resizer: 'default', pipeline: 'default' }),
    row('p2', { resizer: 'default', pipeline: 'avatar' }),
    row('q1', { resizer: 'other', pipeline: 'default' }),
    row('p1', { resizer: 'default', pipeline: 'default' }, '32x32'),
  ],
});

/** A Resizer over a storage holding o, p1, p2 and q1, and a media store whose load is `load`. */
function world(
  opts: {
    load?: (mediaId: string) => Promise<MediaLike | null>;
    withDelete?: boolean;
  } = {},
) {
  const memory = memoryStorage({ withDelete: opts.withDelete ?? true });
  for (const key of ['o', 'p1', 'p2', 'q1']) {
    memory.files.set(key, Buffer.from(key));
  }
  const load = mock.fn(opts.load ?? (async () => null));
  const r = new Resizer({
    logger: silentLogger,
    storage: memory.storage,
    media: fakeMedia({ load }),
  });
  return { ...memory, load, r };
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

  const result = await r.deleteMedia({
    media: lean as unknown as MediaLike,
    originals: 'delete',
  });

  assert.deepEqual(result, { deleted: [], failed: [] });
  assert.deepEqual(deleted, []);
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
