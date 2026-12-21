// The one rule for every automatic delete: a candidate file is deleted only when the fresh read
// after the write shows the media gone, or no preview row and not the original naming it. A failed
// read or a ref that cannot be read keeps every candidate; a delete that rejects is logged and
// returned.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type CleanupArgs,
  type DeletableStorage,
  deleteRefs,
  deleteUnreferenced,
  drainDeferredCleanup,
} from './cleanup.ts';
import { fakeMedia, memoryStorage } from './testHelpers/fakes.ts';
import type { MediaLike, ResizeLogger, StorageRef } from './types.d.ts';

function recordingLogger() {
  const logs: Record<'info' | 'warn' | 'error', unknown[][]> = {
    info: [],
    warn: [],
    error: [],
  };
  const logger: ResizeLogger = {
    info: (...args) => void logs.info.push(args),
    warn: (...args) => void logs.warn.push(args),
    error: (...args) => void logs.error.push(args),
  };
  return { logger, logs };
}

/** A storage with `delete` holding the files a, b and c, a recording logger, and the base args. */
function world(opts: { withDelete?: boolean } = { withDelete: true }) {
  const memory = memoryStorage(opts);
  for (const key of ['a', 'b', 'c']) {
    memory.files.set(key, Buffer.from(key));
  }
  const { logger, logs } = recordingLogger();
  const args: CleanupArgs = {
    storage: memory.storage,
    logger,
    enabled: true,
    who: 'resize worker',
    mediaId: 'm1',
    candidates: [{ key: 'a' }, { key: 'b' }],
    fresh: null,
  };
  return { ...memory, logs, args };
}

const keyOf = (ref: StorageRef) => (ref as { key: string }).key;

test('a media that is gone: every candidate is deleted, each once', async () => {
  const { args, deleted, files, logs } = world();
  const failed = await deleteUnreferenced({
    ...args,
    candidates: [{ key: 'a' }, { key: 'b' }, { key: 'a' }],
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, ['a', 'b']);
  assert.deepEqual([...files.keys()], ['c']);
  assert.deepEqual(logs.warn, []);
});

test('a ref any preview row or the original names is kept, whatever its key order', async () => {
  const { args, deleted, logs } = world();
  const fresh = {
    original: { storageRef: { key: 'a' } },
    previews: [
      {
        resizer: 'other',
        pipeline: 'x',
        storageRef: { bucket: 'p', key: 'b' },
        sizeKey: '10x10',
        format: 'jpeg',
        contentType: 'image/jpeg',
      },
    ],
  } as MediaLike;
  const failed = await deleteUnreferenced({
    ...args,
    candidates: [{ key: 'a' }, { key: 'b', bucket: 'p' }, { key: 'c' }],
    fresh,
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, ['c']);
  assert.deepEqual(logs, { info: [], warn: [], error: [] });
});

test('a ref compares without its top-level namespace: one named with or without it is kept', async () => {
  const { args, deleted, files, logs } = world();
  const fresh = {
    original: { storageRef: { key: 'a' } },
    previews: [
      {
        resizer: 'other',
        pipeline: 'x',
        storageRef: { key: 'b', namespace: 'n' },
        sizeKey: '10x10',
        format: 'jpeg',
        contentType: 'image/jpeg',
      },
    ],
  } as MediaLike;
  const failed = await deleteUnreferenced({
    ...args,
    candidates: [{ key: 'a', namespace: 'n' }, { key: 'b' }],
    fresh,
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, []);
  assert.equal(files.size, 3);
  // Kept as named, not on doubt.
  assert.deepEqual(logs, { info: [], warn: [], error: [] });
});

test('a fresh ref compares in its stored form: a toJSON that reads its key is called with storageRef', async () => {
  const { args, deleted, logs } = world();
  const keyed = {
    key: 'a',
    toJSON: (k: string) =>
      k === 'storageRef' ? { key: 'a' } : { key: 'a', root: true },
  };
  const failed = await deleteUnreferenced({
    ...args,
    candidates: [{ key: 'a' }, { key: 'c' }],
    fresh: { original: { storageRef: keyed }, previews: [] },
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, ['c']);
  assert.deepEqual(logs, { info: [], warn: [], error: [] });
});

test('a failed or skipped read keeps every candidate and logs their refs', async () => {
  const { args, deleted, logs } = world();
  const failed = await deleteUnreferenced({ ...args, fresh: undefined });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, []);
  assert.equal(logs.warn.length, 1);
  const line = String(logs.warn[0][0]);
  assert.match(line, /could not reload media m1/);
  assert.ok(line.includes('"a"'), line);
  assert.ok(line.includes('"b"'), line);
});

test('a row whose ref cannot be read keeps every candidate, and the line carries the error', async () => {
  const { args, deleted, logs } = world();
  const fresh = {
    previews: [
      {
        storageRef: { n: 1n },
        sizeKey: '10x10',
        format: 'jpeg',
        contentType: 'image/jpeg',
      },
    ],
  } as MediaLike;
  const failed = await deleteUnreferenced({ ...args, fresh });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, []);
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][0]), /cannot be read/);
  // What JSON.stringify threw on the bigint.
  assert.ok(logs.warn[0][1] instanceof TypeError);
});

test('an original whose ref cannot be read keeps every candidate, and the line names the original too', async () => {
  const { args, deleted, files, logs } = world();
  const failed = await deleteUnreferenced({
    ...args,
    fresh: { original: { storageRef: { key: 'o', n: 1n } }, previews: [] },
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, []);
  assert.equal(files.size, 3);
  assert.equal(logs.warn.length, 1);
  assert.match(
    String(logs.warn[0][0]),
    /a preview row or the original of media m1 has a storage ref that cannot be read, so 2 unreferenced preview file\(s\) are kept/,
  );
});

test('a gone media deletes a candidate whose own ref cannot be encoded, as its own file', async () => {
  const { args, deleted, files, logs } = world();
  const failed = await deleteUnreferenced({
    ...args,
    candidates: [{ key: 'a' }, { key: 'c', n: 1n }],
    fresh: null,
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, ['a', 'c']);
  assert.deepEqual([...files.keys()], ['b']);
  assert.deepEqual(logs, { info: [], warn: [], error: [] });
});

test('a candidate whose own ref cannot be read is kept and logged; the others still go', async () => {
  const { args, deleted, files, logs } = world();
  const failed = await deleteUnreferenced({
    ...args,
    candidates: [{ key: 'a' }, { key: 'c', n: 1n }],
    fresh: { previews: [] },
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, ['a']);
  assert.ok(files.has('c'));
  assert.equal(logs.warn.length, 1);
  const line = String(logs.warn[0][0]);
  assert.match(line, /media m1/);
  assert.match(line, /kept because their storage ref cannot be read/);
});

test('a delete that rejects is logged and returned; the others still run', async () => {
  const { args, storage, deleted, logs } = world();
  const inner = storage.delete;
  assert.ok(inner);
  const denied = new Error('denied');
  storage.delete = async (ref) => {
    if (keyOf(ref) === 'a') {
      throw denied;
    }
    return inner(ref);
  };
  const failed = await deleteUnreferenced(args);
  assert.deepEqual(failed, [{ key: 'a' }]);
  assert.deepEqual(deleted, ['b']);
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][0]), /could not delete/);
  assert.equal(logs.warn[0][1], denied);
});

test('deleteRefs starts no delete once stop is aborted', async () => {
  // A storage whose delete of 'a' aborts the controller.
  const stopping = () => {
    const { storage, files } = world();
    const inner = storage.delete;
    assert.ok(inner);
    const ctl = new AbortController();
    const aborting: DeletableStorage = Object.assign(storage, {
      delete: async (ref: StorageRef) => {
        await inner(ref);
        if (keyOf(ref) === 'a') {
          ctl.abort();
        }
      },
    });
    return { storage: aborting, files, ctl };
  };
  const refs = [{ key: 'a' }, { key: 'b' }];

  const stopped = stopping();
  assert.deepEqual(
    await deleteRefs(stopped.storage, refs, stopped.ctl.signal),
    { deleted: [{ key: 'a' }], failed: [] },
  );
  assert.ok(stopped.files.has('b'));

  const free = stopping();
  assert.deepEqual(await deleteRefs(free.storage, refs), {
    deleted: refs,
    failed: [],
  });
  assert.deepEqual([...free.files.keys()], ['c']);

  // Aborted before the first delete: none starts.
  const early = world();
  assert.deepEqual(
    await deleteRefs(
      early.storage as DeletableStorage,
      refs,
      AbortSignal.abort(),
    ),
    { deleted: [], failed: [] },
  );
  assert.deepEqual(early.deleted, []);
  assert.equal(early.files.size, 3);
});

test('deleteUnreferenced passes detached to deleteRefs: once aborted, it deletes nothing', async () => {
  const { args, deleted, files, logs } = world();
  const failed = await deleteUnreferenced({
    ...args,
    detached: AbortSignal.abort(),
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, []);
  assert.equal(files.size, 3);
  assert.deepEqual(logs, {
    info: [],
    warn: [
      [
        'resize worker: the task of media m1 was detached at the stop deadline; 2 file(s) are not deleted: storage refs {"key":"a"}, {"key":"b"}',
      ],
    ],
    error: [],
  });
});

/** world() whose storage aborts the returned `detached` after its first delete. */
function detachedAfterFirstDelete() {
  const w = world();
  const inner = w.storage.delete;
  assert.ok(inner);
  const detached = new AbortController();
  w.storage.delete = async (ref) => {
    await inner(ref);
    detached.abort();
  };
  return { ...w, detached };
}

test('deleteUnreferenced deletes nothing more once detached has aborted, and logs the refs it kept', async () => {
  const { args, deleted, logs, detached } = detachedAfterFirstDelete();
  const failed = await deleteUnreferenced({
    ...args,
    detached: detached.signal,
  });
  assert.deepEqual(deleted, ['a']);
  assert.deepEqual(failed, []);
  assert.ok(
    logs.warn.some(
      ([line]) =>
        String(line).includes(
          'detached at the stop deadline; 1 file(s) are not deleted',
        ) && String(line).includes('"b"'),
    ),
  );
});

test('the kept-refs line names each kept file once, and no file that was deleted', async () => {
  const { args, deleted, files, logs, detached } = detachedAfterFirstDelete();
  const failed = await deleteUnreferenced({
    ...args,
    candidates: [{ key: 'a' }, { key: 'b' }, { key: 'a' }, { key: 'b' }],
    detached: detached.signal,
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(deleted, ['a']);
  assert.ok(files.has('b'));
  assert.deepEqual(logs.warn, [
    [
      'resize worker: the task of media m1 was detached at the stop deadline; 1 file(s) are not deleted: storage refs {"key":"b"}',
    ],
  ]);
});

test('a delete that failed before the deadline is not in the kept-refs line', async () => {
  const w = world();
  const detached = new AbortController();
  w.storage.delete = async () => {
    detached.abort();
    throw new Error('denied');
  };
  const failed = await deleteUnreferenced({
    ...w.args,
    detached: detached.signal,
  });
  assert.deepEqual(failed, [{ key: 'a' }]);
  assert.deepEqual(
    w.logs.warn.map(([line]) => line),
    [
      'resize worker: could not delete the preview file {"key":"a"} of media m1; it stays in storage',
      'resize worker: the task of media m1 was detached at the stop deadline; 1 file(s) are not deleted: storage refs {"key":"b"}',
    ],
  );
});

test('off, or a storage without delete: nothing is deleted or logged', async () => {
  const off = world();
  assert.deepEqual(
    await deleteUnreferenced({ ...off.args, enabled: false }),
    [],
  );
  assert.deepEqual(off.deleted, []);
  assert.equal(off.files.size, 3);
  assert.deepEqual(off.logs, { info: [], warn: [], error: [] });

  const without = world({});
  assert.equal(without.storage.delete, undefined);
  assert.deepEqual(await deleteUnreferenced(without.args), []);
  assert.equal(without.files.size, 3);
  assert.deepEqual(without.logs, { info: [], warn: [], error: [] });
});

test('a deferred drain never exceeds its limit when a custom store returns an oversized batch', async () => {
  const { storage, deleted, files } = world();
  const acknowledged: string[][] = [];
  const media = fakeMedia({
    pendingCleanup: async () =>
      ['a', 'b', 'c'].map((id) => ({
        id,
        resizer: 'r',
        ref: { key: id },
        notBefore: new Date(0),
      })),
    acknowledgeCleanup: async (_id, ids) => void acknowledged.push(ids),
  });
  const result = await drainDeferredCleanup({
    media,
    storage,
    mediaId: 'm',
    resizer: 'r',
    limit: 1,
  });
  assert.deepEqual(result, { deleted: [{ key: 'a' }], failed: [] });
  assert.deepEqual(deleted, ['a']);
  assert.deepEqual([...files.keys()], ['b', 'c']);
  assert.deepEqual(acknowledged, [['a']]);
});
