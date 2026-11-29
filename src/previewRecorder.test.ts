// The persist step of a render: one appendPreviews for the new rows, one replacePreviews for the
// rows that replace stored ones, then the reconciliation of what the media store kept against what
// was generated (rows another worker stored first, fresh or not, a media that is gone, rows a store
// left out, a failed write).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog } from './catalog.ts';
import type { MediaStore } from './contracts/media.ts';
import { getPreviewIdentity } from './images.ts';
import {
  describeRef,
  PreviewRecorder,
  rowsNotKept,
  rowsWithoutIdentity,
} from './previewRecorder.ts';
import { fakeMedia } from './testHelpers/fakes.ts';
import { stampFresh } from './testHelpers/fresh.ts';
import { makeImageConfig } from './testHelpers/resizeConfig.ts';
import type {
  MediaLike,
  Preview,
  PreviewScope,
  ResizeLogger,
} from './types.d.ts';

const scope: PreviewScope = { resizer: 'default', pipeline: 'default' };
const config = makeImageConfig();
// The original every reloaded media holds: the rows stamped fresh for it are another worker's
// fresh rows.
const original = { storageRef: { key: 'o' }, width: 64, height: 48 };

function preview(sizeKey: string, key: string): Preview {
  return {
    storageRef: { key },
    identity: getPreviewIdentity(scope, sizeKey, 'jpeg'),
    resizer: scope.resizer,
    pipeline: scope.pipeline,
    sizeKey,
    format: 'jpeg',
    contentType: 'image/jpeg',
  };
}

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

test('a PreviewRecorder needs only a catalog, a media store and a logger, and returns the previews the store kept', async () => {
  const already = preview('20x20', 'theirs.jpg');
  const rows = new Map<string, Preview[]>([['m1', [already]]]);
  const base = fakeMedia({ previews: rows });
  const media = fakeMedia({
    previews: rows,
    // The other worker's row is fresh: it carries the signatures this original and config give.
    load: async (mediaId) =>
      stampFresh({ original, previews: rows.get(mediaId) ?? [] }, { config }),
    // The store resolves with its own copies of the rows it stored (a driver's documents).
    appendPreviews: async (mediaId, previews, dims) =>
      (await base.appendPreviews(mediaId, previews, dims)).map((row) => ({
        ...row,
      })),
  });
  const { logger, logs } = recordingLogger();
  const recorder = new PreviewRecorder({
    catalog: new Catalog({ config }),
    media,
    logger,
  });

  const mine = preview('40x40', 'mine.jpg');
  const duplicate = preview('20x20', 'dup.jpg');
  const result = await recorder.record('m1', scope, [mine, duplicate]);

  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0], mine, 'the generated object, not the copy');
  assert.deepEqual(result.alreadyStored, [duplicate.identity]);
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][0]), /already stored by another worker/);
  assert.match(String(logs.warn[0][0]), /dup\.jpg/);
  assert.deepEqual(logs.error, []);
});

test('a store that resolves undefined is RESIZE_MEDIA_APPEND_RESULT_INVALID', async () => {
  const media = fakeMedia({
    appendPreviews: (async () => undefined) as never,
  });
  const { logger, logs } = recordingLogger();
  const recorder = new PreviewRecorder({
    catalog: new Catalog({ config: makeImageConfig() }),
    media,
    logger,
  });
  const result = await recorder.record('m1', scope, [
    preview('40x40', 'mine.jpg'),
  ]);
  const error = result.failure?.error as { code?: string; retryable?: boolean };
  assert.equal(error.code, 'RESIZE_MEDIA_APPEND_RESULT_INVALID');
  assert.equal(error.retryable, true);
  assert.deepEqual(result.stored, []);
  // The caller rethrows and reports it; the recorder itself logs nothing for it.
  assert.deepEqual(logs, { info: [], warn: [], error: [] });
});

/** A recorder over `media` with a recording logger, on the shared config. */
function recorderOver(media: MediaStore) {
  const { logger, logs } = recordingLogger();
  return {
    recorder: new PreviewRecorder({
      catalog: new Catalog({ config }),
      media,
      logger,
    }),
    logs,
  };
}

/** A media store over `rows` that records the order of its writes. */
function recordingStore(rows: Map<string, Preview[]>) {
  const base = fakeMedia({ previews: rows });
  const calls: Array<
    | {
        write: 'append';
        previews: Preview[];
        dims?: { width: number; height: number };
      }
    | { write: 'replace'; identities: string[]; rows: Preview[] }
  > = [];
  const media = fakeMedia({
    previews: rows,
    load: async (mediaId) => ({ original, previews: rows.get(mediaId) ?? [] }),
    appendPreviews: async (mediaId, previews, dims) => {
      calls.push({ write: 'append', previews, ...(dims ? { dims } : {}) });
      return base.appendPreviews(mediaId, previews, dims);
    },
    replacePreviews: async (mediaId, identities, previews) => {
      calls.push({ write: 'replace', identities, rows: previews });
      return base.replacePreviews(mediaId, identities, previews);
    },
  });
  return { media, calls };
}

test('record() appends new rows, then replaces the rows in replacing, and returns the removed rows', async () => {
  const old = preview('20x20', 'old.jpg');
  const rows = new Map<string, Preview[]>([['m1', [old]]]);
  const { media, calls } = recordingStore(rows);
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const added = preview('40x40', 'added.jpg');
  const result = await recorder.record('m1', scope, [replacement, added], {
    replacing: new Set([replacement.identity as string]),
  });
  // The replaced identities are named too, so a store that removes only by that argument (one
  // written when the core called it from invalidate() alone) removes the old rows.
  assert.deepEqual(calls, [
    { write: 'append', previews: [added] },
    {
      write: 'replace',
      identities: [replacement.identity],
      rows: [replacement],
    },
  ]);
  // The generated objects, in the order given.
  assert.deepEqual(result.stored, [replacement, added]);
  assert.equal(result.stored[0], replacement);
  assert.deepEqual(result.removed, [old]);
  assert.deepEqual(result.alreadyStored, []);
  assert.deepEqual(result.blocked, []);
  assert.deepEqual(rows.get('m1'), [added, replacement]);
  assert.equal(logs.info.length, 1);
  assert.equal(
    logs.info[0][0],
    'resize: replaced 1 outdated preview(s) of media m1: storage refs {"key":"old.jpg"}',
  );
  assert.deepEqual(logs.warn, []);
  assert.deepEqual(logs.error, []);
});

test('an all-replacement batch with backfillDims calls appendPreviews(id, [], dims) before the replace', async () => {
  const old = preview('20x20', 'old.jpg');
  const rows = new Map<string, Preview[]>([['m1', [old]]]);
  const { media, calls } = recordingStore(rows);
  const { recorder } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const dims = { width: 64, height: 48 };
  const result = await recorder.record('m1', scope, [replacement], {
    backfillDims: dims,
    replacing: new Set([replacement.identity as string]),
  });
  assert.deepEqual(calls, [
    { write: 'append', previews: [], dims },
    {
      write: 'replace',
      identities: [replacement.identity],
      rows: [replacement],
    },
  ]);
  assert.deepEqual(result.stored, [replacement]);
  assert.deepEqual(result.removed, [old]);
});

test('a replace on a store without replacePreviews is RESIZE_MEDIA_REPLACE_MISSING', async () => {
  let appended = false;
  const media = {
    loadMedia: async () => null,
    appendPreviews: async (_id: string, previews: Preview[]) => {
      appended = true;
      return previews;
    },
  } as unknown as MediaStore;
  const { recorder } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record(
    'm1',
    scope,
    [replacement, preview('40x40', 'added.jpg')],
    { replacing: new Set([replacement.identity as string]) },
  );
  const error = result.failure?.error as { code?: string; retryable?: boolean };
  assert.equal(error.code, 'RESIZE_MEDIA_REPLACE_MISSING');
  assert.equal(error.retryable, true);
  // It fails before any write.
  assert.equal(appended, false);
});

test('a replace result that is not { stored, removed } is RESIZE_MEDIA_REPLACE_RESULT_INVALID', async () => {
  const media = fakeMedia({
    replacePreviews: (async () => ({ stored: [] })) as never,
  });
  const { recorder } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  const error = result.failure?.error as {
    code?: string;
    message?: string;
    retryable?: boolean;
  };
  assert.equal(error.code, 'RESIZE_MEDIA_REPLACE_RESULT_INVALID');
  assert.equal(error.retryable, true);
  assert.equal(
    error.message,
    "resize: the media store's replacePreviews resolved with something other than { stored, removed } — resolve with the rows it stored and removed ([] when none)",
  );
});

test('a rejected replace logs the unrecorded refs and returns the error, with what the append stored', async () => {
  const old = preview('20x20', 'old.jpg');
  const db = new Error('db');
  const media = fakeMedia({
    // The old row of the identity is still there; the new row is not.
    load: async (): Promise<MediaLike> => ({ original, previews: [old] }),
    replacePreviews: async () => {
      throw db;
    },
  });
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const added = preview('40x40', 'added.jpg');
  const result = await recorder.record('m1', scope, [replacement, added], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.equal(result.failure?.error, db);
  // The append before the failed replace stored its row.
  assert.deepEqual(result.stored, [added]);
  assert.equal(logs.error.length, 1);
  assert.equal(
    logs.error[0][0],
    'resize: replacing previews failed for media m1; 1 of 1 uploaded preview(s) are not recorded: storage refs {"key":"new.jpg"}',
  );
  assert.equal(logs.error[0][1], db);
});

test('a replace that stores and removes nothing means the media is gone: one warning with the refs', async () => {
  const media = fakeMedia({
    replacePreviews: async () => ({ stored: [], removed: [] }),
  });
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.deepEqual(result, {
    stored: [],
    alreadyStored: [],
    blocked: [],
    refused: [],
    removed: [],
  });
  assert.equal(logs.warn.length, 1);
  assert.equal(
    logs.warn[0][0],
    'resize: media m1 no longer exists; 1 uploaded preview(s) are not recorded: storage refs {"key":"new.jpg"}',
  );
  assert.deepEqual(logs.info, []);
});

test('a replace that stores and removes nothing while the media exists was refused: its identities, one warning, no gone line', async () => {
  const media = fakeMedia({
    load: async () => ({ id: 'm1', original, previews: [] }),
    replacePreviews: async () => ({ stored: [], removed: [] }),
  });
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.deepEqual(result, {
    stored: [],
    alreadyStored: [],
    blocked: [],
    refused: [replacement.identity],
    removed: [],
  });
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][0]), /refused to replace 1 preview row/);
  assert.match(String(logs.warn[0][0]), /new\.jpg/);
  assert.doesNotMatch(String(logs.warn[0][0]), /could not be reloaded/);
  const lines = [...logs.info, ...logs.warn, ...logs.error];
  assert.ok(!lines.some((l) => /no longer exists/.test(String(l[0]))));
});

test('a refused replace whose reload fails is still refused, and logged as unchecked', async () => {
  const media = fakeMedia({
    load: async () => {
      throw new Error('db down');
    },
    replacePreviews: async () => ({ stored: [], removed: [] }),
  });
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.deepEqual(result, {
    stored: [],
    alreadyStored: [],
    blocked: [],
    refused: [replacement.identity],
    removed: [],
  });
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][0]), /refused to replace 1 preview row/);
  assert.match(String(logs.warn[0][0]), /could not be reloaded to check/);
  assert.match(String(logs.warn[0][0]), /new\.jpg/);
});

test('one record() whose append is stored and whose replace is refused reports each in its own list', async () => {
  const rows = new Map<string, Preview[]>([['m1', []]]);
  const media = fakeMedia({
    previews: rows,
    load: async () => ({ id: 'm1', original, previews: rows.get('m1') ?? [] }),
    replacePreviews: async () => ({ stored: [], removed: [] }),
  });
  const { recorder, logs } = recorderOver(media);
  const appended = preview('40x40', 'mine.jpg');
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record('m1', scope, [appended, replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.deepEqual(result, {
    stored: [appended],
    alreadyStored: [],
    blocked: [],
    refused: [replacement.identity],
    removed: [],
  });
  assert.deepEqual(rows.get('m1'), [appended]);
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][0]), /refused to replace 1 preview row/);
  assert.doesNotMatch(String(logs.warn[0][0]), /mine\.jpg/);
  assert.deepEqual(logs.error, []);
});

test('record() passes opts.expected to replacePreviews', async () => {
  const old = preview('20x20', 'old.jpg');
  const calls: unknown[][] = [];
  const media = fakeMedia({
    replacePreviews: async (...args: unknown[]) => {
      calls.push(args);
      return { stored: args[2] as Preview[], removed: [old] };
    },
  });
  const { recorder } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const expected = [old];
  await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
    expected,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][3], { expected });
  assert.equal((calls[0][3] as { expected: Preview[] }).expected, expected);
  // Without `expected`, the store is called with three arguments, as before.
  await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.equal(calls[1].length, 3);
  // An empty `expected` (no row at the start of the render) still fences.
  await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
    expected: [],
  });
  assert.deepEqual(calls[2][3], { expected: [] });
});

test('record() makes no write once detached has aborted, and logs the rows it did not write', async () => {
  const old = preview('20x20', 'old.jpg');
  const rows = new Map([['m1', [old]]]);
  const { media, calls } = recordingStore(rows);
  const detached = new AbortController();
  const append = media.appendPreviews.bind(media);
  // The stop deadline passes while the append runs.
  media.appendPreviews = async (...args) => {
    const out = await append(...args);
    detached.abort();
    return out;
  };
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const added = preview('40x40', 'added.jpg');
  const result = await recorder.record('m1', scope, [replacement, added], {
    replacing: new Set([replacement.identity as string]),
    detached: detached.signal,
  });
  assert.deepEqual(
    calls.map((c) => c.write),
    ['append'],
  );
  assert.deepEqual(result.stored, [added]);
  const error = result.failure?.error as { code?: string };
  assert.equal(error.code, 'RESIZE_WORKER_INCOMPLETE');
  assert.deepEqual(
    logs.warn.map((a) => a[0]),
    [
      'resize worker: the task of media m1 was detached at the stop deadline; 1 uploaded preview(s) are not recorded: storage refs {"key":"new.jpg"}',
    ],
  );
});

test('record() with detached already aborted writes nothing', async () => {
  const old = preview('20x20', 'old.jpg');
  const rows = new Map([['m1', [old]]]);
  const { media, calls } = recordingStore(rows);
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const added = preview('40x40', 'added.jpg');
  const result = await recorder.record('m1', scope, [replacement, added], {
    replacing: new Set([replacement.identity as string]),
    detached: AbortSignal.abort(),
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(result.stored, []);
  const error = result.failure?.error as { code?: string };
  assert.equal(error.code, 'RESIZE_WORKER_INCOMPLETE');
  // The appends and the replacements: no upload goes unnamed.
  assert.deepEqual(
    logs.warn.map((a) => a[0]),
    [
      'resize worker: the task of media m1 was detached at the stop deadline; 2 uploaded preview(s) are not recorded: storage refs {"key":"added.jpg"}, {"key":"new.jpg"}',
    ],
  );
});

test('a detached record() under a logger whose warn throws still fails as incomplete, and the line goes to the console', async (t) => {
  const { media, calls } = recordingStore(new Map());
  const consoleWarn = t.mock.method(console, 'warn', () => {});
  const recorder = new PreviewRecorder({
    catalog: new Catalog({ config }),
    media,
    logger: {
      info() {},
      warn() {
        throw new TypeError('the logger broke');
      },
      error() {},
    },
  });
  const result = await recorder.record(
    'm1',
    scope,
    [preview('40x40', 'added.jpg')],
    { detached: AbortSignal.abort() },
  );
  assert.deepEqual(calls, []);
  const error = result.failure?.error as { code?: string };
  assert.equal(error.code, 'RESIZE_WORKER_INCOMPLETE');
  assert.deepEqual(
    consoleWarn.mock.calls.map((c) => c.arguments),
    [
      [
        'resize worker: the task of media m1 was detached at the stop deadline; 1 uploaded preview(s) are not recorded: storage refs {"key":"added.jpg"}',
      ],
    ],
  );
});

test('a left-out append whose reload fails is refused, neither already stored nor blocked', async () => {
  const media = fakeMedia({
    load: async () => {
      throw new Error('db down');
    },
    appendPreviews: async () => [],
  });
  const { recorder, logs } = recorderOver(media);
  const mine = preview('20x20', 'mine.jpg');
  const result = await recorder.record('m1', scope, [mine]);
  assert.equal(result.failure, undefined);
  assert.deepEqual(result.stored, []);
  assert.deepEqual(result.alreadyStored, []);
  assert.deepEqual(result.blocked, []);
  assert.deepEqual(result.refused, [mine.identity]);
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0][0]), /could not be reloaded to tell why/);
  assert.match(String(logs.warn[0][0]), /mine\.jpg/);
  assert.deepEqual(logs.error, []);
});

test('no replaced line when nothing was removed', async () => {
  // A row from before rows carried an identity: never removed, so the new row lands beside it.
  const { identity: _none, ...identityLess } = preview('20x20', 'old.jpg');
  const rows = new Map<string, Preview[]>([['m1', [identityLess]]]);
  const { media } = recordingStore(rows);
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.deepEqual(result.stored, [replacement]);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(rows.get('m1'), [identityLess, replacement]);
  assert.deepEqual(logs, { info: [], warn: [], error: [] });
});

test("a row left out for another worker's row with other signatures is blocked, not already stored", async () => {
  // The other worker's row has no signatures: stale for this original and config.
  const theirs = preview('20x20', 'theirs.jpg');
  const rows = new Map<string, Preview[]>([['m1', [theirs]]]);
  const { media } = recordingStore(rows);
  const { recorder, logs } = recorderOver(media);
  const mine = preview('20x20', 'mine.jpg');
  const result = await recorder.record('m1', scope, [mine]);
  assert.deepEqual(result.stored, []);
  assert.deepEqual(result.alreadyStored, []);
  assert.deepEqual(result.blocked, [mine.identity]);
  assert.equal(logs.warn.length, 1);
  assert.match(
    String(logs.warn[0][0]),
    /with other settings or from another original/,
  );
  assert.match(String(logs.warn[0][0]), /mine\.jpg/);
  assert.deepEqual(logs.error, []);
});

test('a failed append of the dimensions alone is logged as such, and returned', async () => {
  const db = new Error('db');
  const media = fakeMedia({
    appendPreviews: async () => {
      throw db;
    },
  });
  const { recorder, logs } = recorderOver(media);
  const result = await recorder.record('m1', scope, [], {
    backfillDims: { width: 64, height: 48 },
  });
  assert.equal(result.failure?.error, db);
  assert.equal(logs.error.length, 1);
  assert.equal(
    logs.error[0][0],
    "resize: recording the original's dimensions failed for media m1 (64×48); no uploaded preview is affected",
  );
  assert.equal(logs.error[0][1], db);
});

// A row as the worker writes it: signed.
const signed = (sizeKey: string, key: string): Preview => ({
  ...preview(sizeKey, key),
  origin: 'o1',
  encodeSig: 'e1',
});

test('rowsNotKept: a row read back as written is kept, whatever else the store added or dropped', () => {
  const row: Preview = { ...signed('20x20', 'a'), fit: true, bytes: 5 };
  const { fit: _fit, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [{ ...back, bytes: 6 }]), []);
});

test('rowsNotKept: no row under the ref raises nothing (a lagging reload, or a reshaped ref)', () => {
  const row = signed('20x20', 'a');
  for (const back of [
    undefined,
    null,
    [],
    [signed('20x20', 'other')],
    [{ ...row, encodeSig: 'x', storageRef: { key: 'a', extra: 1 } }],
  ]) {
    assert.deepEqual(rowsNotKept([row], back), []);
  }
});

test('rowsNotKept: names every field the row under the ref lost or changed, in one order', () => {
  const row = signed('20x20', 'a');
  const { encodeSig: _sig, origin: _origin, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [{ ...back, format: 'webp' }]), [
    {
      identity: row.identity as string,
      fields: ['origin', 'encodeSig', 'format'],
    },
  ]);
});

test('rowsNotKept: one ref for two rows: each written row finds its own in the group', () => {
  const a = signed('20x20', 'same');
  const b = signed('40x40', 'same');
  assert.deepEqual(rowsNotKept([a, b], [a, b]), []);
  // The first row under the ref is another size key's: comparing with it alone is a false alarm.
  assert.deepEqual(rowsNotKept([b], [a, b]), []);
});

test('rowsNotKept: one ref for two rows, one lost a field: that row and that field, from the closest row of the group', () => {
  const a = signed('20x20', 'same');
  const b = signed('40x40', 'same');
  const { encodeSig: _sig, ...lost } = b;
  assert.deepEqual(rowsNotKept([a, b], [a, lost]), [
    { identity: b.identity as string, fields: ['encodeSig'] },
  ]);
});

test('rowsNotKept: a read-back row without a ref, and a ref JSON cannot encode, do not throw', () => {
  const big: Preview = { ...signed('20x20', 'a'), storageRef: { n: 1n } };
  const noRef = { sizeKey: '20x20' } as Preview;
  assert.deepEqual(rowsNotKept([big], [noRef, big]), []);
});

test('rowsNotKept: a read finds a row by its resizer, pipeline and filters too', () => {
  const row: Preview = {
    ...signed('20x20', 'a'),
    resizer: 'listings',
    pipeline: 'x',
    filters: { blur: 2, mode: 'soft' },
  };
  const { resizer: _r, pipeline: _p, filters: _f, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [back]), [
    {
      identity: row.identity as string,
      fields: ['resizer', 'pipeline', 'filters'],
    },
  ]);
  // Another key order and an absent default say nothing.
  assert.deepEqual(
    rowsNotKept([row], [{ ...row, filters: { mode: 'soft', blur: 2 } }]),
    [],
  );
  const { resizer: _d, pipeline: _e, ...plain } = signed('20x20', 'b');
  assert.deepEqual(rowsNotKept([signed('20x20', 'b')], [plain]), []);
});

test('rowsNotKept: a row that lost its contentType cannot be served, so it is named', () => {
  const row = signed('20x20', 'a');
  const { contentType: _type, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [back as Preview]), [
    { identity: row.identity as string, fields: ['contentType'] },
  ]);
});

test("rowsNotKept: a contentType in the store's own form still serves the row, so only losing it counts", () => {
  const row = signed('20x20', 'a');
  assert.deepEqual(
    rowsNotKept([row], [{ ...row, contentType: 'IMAGE/JPEG' }]),
    [],
  );
  assert.deepEqual(rowsNotKept([row], [{ ...row, contentType: '' }]), [
    { identity: row.identity as string, fields: ['contentType'] },
  ]);
});

test('rowsNotKept: identity does not decide: absent, null or in its own form, the row is kept', () => {
  const row = signed('20x20', 'a');
  const { identity: _identity, ...absent } = row;
  for (const back of [
    absent,
    { ...row, identity: null },
    { ...row, identity: 'own/20x20' },
  ]) {
    assert.deepEqual(rowsNotKept([row], [back as Preview]), []);
  }
});

test('rowsNotKept: the group rule picks a row by what a read uses, not by identity', () => {
  const noIdentity = ({ identity: _identity, ...row }: Preview) =>
    row as Preview;
  const a = signed('20x20', 'same');
  const b = signed('40x40', 'same');
  assert.deepEqual(rowsNotKept([a, b], [noIdentity(a), noIdentity(b)]), []);
  // Another size key's row differs in one field too, sizeKey, but a read would never take it for
  // this row: the row of this size key decides.
  const { encodeSig: _sig, ...lost } = noIdentity(b);
  assert.deepEqual(rowsNotKept([b], [noIdentity(a), lost as Preview]), [
    { identity: b.identity as string, fields: ['encodeSig'] },
  ]);
});

test('rowsNotKept: a row that comes back without a storageRef, every compared field as written, names storageRef', () => {
  const row = signed('20x20', 'a');
  const { storageRef: _ref, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [back as Preview]), [
    { identity: row.identity as string, fields: ['storageRef'] },
  ]);
  assert.deepEqual(
    rowsNotKept([row], [{ ...back, storageRef: null } as unknown as Preview]),
    [{ identity: row.identity as string, fields: ['storageRef'] }],
  );
  // Another row's: a read would not take it for this one.
  const { storageRef: _other, ...another } = signed('40x40', 'b');
  assert.deepEqual(rowsNotKept([row], [another as Preview]), []);
  // The row is there under its ref: nothing was lost.
  assert.deepEqual(rowsNotKept([row], [back as Preview, row]), []);
});

test('rowsNotKept: where matching by storageRef stops, as the docs state it', () => {
  const row: Preview = { ...signed('20x20', 'a'), fit: true };
  const {
    storageRef: _ref,
    resizer: _resizer,
    pipeline: _pipeline,
    identity: _identity,
    fit: _fit,
    ...lostWithDefaults
  } = row;
  // Lost with fields at their defaults, and with identity and fit, which are not compared: caught.
  assert.deepEqual(rowsNotKept([row], [lostWithDefaults as Preview]), [
    { identity: row.identity as string, fields: ['storageRef'] },
  ]);
  // Lost with encodeSig: no row is under the ref, and the row without one differs, so it escapes.
  const { storageRef: _ref2, encodeSig: _sig, ...lostWithSig } = row;
  assert.deepEqual(rowsNotKept([row], [lostWithSig as Preview]), []);
  // Changed to another value, with nothing left under the old ref: it escapes.
  assert.deepEqual(
    rowsNotKept([row], [{ ...row, storageRef: { key: 'z' } }]),
    [],
  );
  // Two rows' refs swapped: the row now under each old ref differs in sizeKey, so both are caught.
  const other = signed('40x40', 'b');
  assert.deepEqual(
    rowsNotKept(
      [row, other],
      [
        { ...row, storageRef: other.storageRef },
        { ...other, storageRef: row.storageRef },
      ],
    ),
    [
      { identity: row.identity as string, fields: ['sizeKey'] },
      { identity: other.identity as string, fields: ['sizeKey'] },
    ],
  );
});

test('rowsNotKept: an old row without a ref, of the same size and format, is not this row: it has no signatures', () => {
  const row = signed('20x20', 'a');
  // A flat row from before rows had a storageRef, which 0.3.0 left unmigrated.
  const flat = {
    key: 'old.jpg',
    bucket: 'b',
    sizeKey: row.sizeKey,
    format: row.format,
    contentType: row.contentType,
  } as unknown as Preview;
  assert.deepEqual(rowsNotKept([row], [flat]), []);
  // One signature matching does not make it this row either.
  assert.deepEqual(rowsNotKept([row], [{ ...flat, origin: row.origin }]), []);
});

for (const field of ['format', 'filters', 'pipeline'] as const) {
  test(`rowsNotKept: one ref for two rows, one lost ${field}: a tie with the other size key's row goes to the row of this identity`, () => {
    const scoped = (sizeKey: string): Preview => ({
      ...signed(sizeKey, 'same'),
      pipeline: 'x',
      filters: { blur: 2 },
      identity: `default:x:${sizeKey}:jpeg:blur:2`,
    });
    const a = scoped('20x20');
    const b = scoped('40x40');
    const { [field]: _lost, ...lost } = b;
    // Each differs in one field a read uses, and the other size key's row comes first.
    assert.deepEqual(rowsNotKept([b], [a, lost as Preview]), [
      { identity: b.identity as string, fields: [field] },
    ]);
  });
}

test('rowsNotKept: a tie with no identity to break it stays with the first row, and an identity that cannot be read breaks none', () => {
  const a = signed('20x20', 'same');
  const b = signed('40x40', 'same');
  const { format: _format, identity: _identity, ...lost } = b;
  assert.deepEqual(rowsNotKept([b], [a, lost as Preview]), [
    { identity: b.identity as string, fields: ['sizeKey'] },
  ]);
  const { format: _lostFormat, ...kept } = b;
  assert.deepEqual(
    rowsNotKept([b], [throwing(a, 'identity'), kept as Preview]),
    [{ identity: b.identity as string, fields: ['format'] }],
  );
  assert.deepEqual(
    rowsNotKept([b], [a, throwing(kept as Preview, 'identity')]),
    [{ identity: b.identity as string, fields: ['sizeKey'] }],
  );
});

test('rowsWithoutIdentity: names a kept row whose identity is absent or differs, and no other', () => {
  const row = signed('20x20', 'a');
  const { identity: _identity, ...absent } = row;
  assert.deepEqual(rowsWithoutIdentity([row], [row]), []);
  for (const back of [
    absent,
    { ...row, identity: null },
    { ...row, identity: 'own/20x20' },
  ]) {
    assert.deepEqual(rowsWithoutIdentity([row], [back as Preview]), [
      row.identity,
    ]);
  }
  // Not kept, or not back: the task's fate is decided elsewhere.
  const { origin: _origin, ...lost } = absent;
  assert.deepEqual(rowsWithoutIdentity([row], [lost as Preview]), []);
  assert.deepEqual(rowsWithoutIdentity([row], []), []);
  assert.deepEqual(rowsWithoutIdentity([row], undefined), []);
  // One ref for two rows: another size key's identity says nothing about this row.
  const a = signed('20x20', 'same');
  const b = signed('40x40', 'same');
  assert.deepEqual(rowsWithoutIdentity([a, b], [a, b]), []);
  // Two rows kept for one identity: one that holds it is enough.
  assert.deepEqual(rowsWithoutIdentity([row], [absent as Preview, row]), []);
});

// ---- The check must never fail a task whose work is done.

const hostileRef = (): Preview['storageRef'] => ({
  toJSON() {
    throw new TypeError('no JSON');
  },
  toString() {
    throw new TypeError('no string');
  },
});

const throwing = (row: Preview, field: keyof Preview): Preview =>
  Object.defineProperty({ ...row }, field, {
    enumerable: true,
    get() {
      throw new TypeError(`no ${field}`);
    },
  });

test('a ref whose JSON and String() both throw: an unrelated row, and a row under the written ref, are skipped', () => {
  const row = signed('20x20', 'a');
  const hostile = { ...signed('40x40', 'b'), storageRef: hostileRef() };
  assert.deepEqual(rowsNotKept([row], [hostile, row]), []);
  assert.deepEqual(rowsWithoutIdentity([row], [hostile, row]), []);
  // A written row with that ref cannot be judged, whatever came back with it.
  const written = { ...row, storageRef: hostileRef() };
  const { encodeSig: _sig, ...lost } = written;
  assert.deepEqual(rowsNotKept([written], [lost as Preview, hostile]), []);
  assert.deepEqual(rowsWithoutIdentity([written], [lost as Preview]), []);
});

test('two refs JSON cannot encode are not one locator: an unrelated row raises nothing', () => {
  const row: Preview = { ...signed('20x20', 'a'), storageRef: { n: 1n } };
  const other: Preview = { ...signed('40x40', 'b'), storageRef: { n: 2n } };
  assert.deepEqual(rowsNotKept([row], [other]), []);
});

test('a throwing identity getter: an unrelated row, and a row under the written ref, raise nothing', () => {
  const row = signed('20x20', 'a');
  const unrelated = throwing(signed('40x40', 'b'), 'identity');
  const under = throwing(row, 'identity');
  for (const back of [[unrelated, row], [under], [unrelated]]) {
    assert.deepEqual(rowsNotKept([row], back), []);
    assert.deepEqual(rowsWithoutIdentity([row], back), []);
  }
});

test('a row whose compared field throws is skipped; the rows beside it still decide', () => {
  const row = signed('20x20', 'a');
  const unreadable = throwing(row, 'encodeSig');
  assert.deepEqual(rowsNotKept([row], [unreadable]), []);
  assert.deepEqual(rowsNotKept([row], [unreadable, row]), []);
  const { origin: _origin, ...lost } = row;
  assert.deepEqual(rowsNotKept([row], [unreadable, lost as Preview]), [
    { identity: row.identity as string, fields: ['origin'] },
  ]);
  // A null among the rows reads as a row that cannot be read.
  assert.deepEqual(rowsNotKept([row], [null as unknown as Preview, row]), []);
});

test('nothing written: the rows that came back are never read', () => {
  const unreadable = {
    [Symbol.iterator]() {
      throw new TypeError('no rows');
    },
  } as unknown as Preview[];
  assert.deepEqual(rowsNotKept([], unreadable), []);
  assert.deepEqual(rowsWithoutIdentity([], unreadable), []);
});

test('a failed replace with a hostile ref on a reloaded row still returns the store error, and logs its line', async () => {
  const db = new Error('db');
  const hostile = { ...signed('40x40', 'b'), storageRef: hostileRef() };
  const media = fakeMedia({
    load: async (): Promise<MediaLike> => ({ original, previews: [hostile] }),
    replacePreviews: async () => {
      throw db;
    },
  });
  const { recorder, logs } = recorderOver(media);
  const replacement = preview('20x20', 'new.jpg');
  const result = await recorder.record('m1', scope, [replacement], {
    replacing: new Set([replacement.identity as string]),
  });
  assert.equal(result.failure?.error, db);
  assert.equal(logs.error.length, 1);
  assert.match(String(logs.error[0][0]), /new\.jpg/);
});

test('a hostile ref on an uploaded row still gets its log line', async () => {
  const hostile = { ...preview('20x20', 'x'), storageRef: hostileRef() };
  const media = fakeMedia({
    load: async (): Promise<MediaLike> => ({ original, previews: [] }),
    appendPreviews: async () => [],
  });
  const { recorder, logs } = recorderOver(media);
  const result = await recorder.record('m1', scope, [hostile]);
  assert.equal(result.failure, undefined);
  assert.match(String(logs.error[0][0]), /cannot be printed/);
});

test('describeRef: key order does not matter, at any depth, and refs of another value stay apart', () => {
  const ref = (storageRef: unknown) => ({ storageRef }) as Preview;
  assert.equal(
    describeRef(
      ref({ key: 'k', bucket: 'b', extra: { z: 1, a: [{ y: 1, x: 2 }] } }),
    ),
    describeRef(
      ref({ extra: { a: [{ x: 2, y: 1 }], z: 1 }, bucket: 'b', key: 'k' }),
    ),
  );
  assert.equal(
    describeRef(ref({ key: 'k', bucket: 'b' })),
    '{"bucket":"b","key":"k"}',
  );
  assert.notEqual(
    describeRef(ref({ key: 'k', bucket: 'b' })),
    describeRef(ref({ key: 'k', bucket: 'c' })),
  );
  assert.equal(describeRef(ref('plain/key.webp')), '"plain/key.webp"');
});

test('describeRef: reads a ref as the database stores it, and never throws', () => {
  const ref = (storageRef: unknown) => ({ storageRef }) as Preview;
  assert.equal(
    describeRef(ref({ toJSON: (key: string) => ({ under: key }) })),
    '{"under":"storageRef"}',
  );
  assert.equal(describeRef(ref(1n)), '1');
  assert.equal(describeRef(ref(undefined)), 'undefined');
  const unprintable = {
    toJSON() {
      throw new Error('no JSON');
    },
    toString() {
      throw new Error('no text');
    },
  };
  assert.equal(
    describeRef(ref(unprintable)),
    '(a storage ref that cannot be printed)',
  );
  assert.equal(
    describeRef(null as unknown as Preview),
    '(a storage ref that cannot be printed)',
  );
});

test('rowsNotKept: a ref read back with its keys in another order is the same ref', () => {
  const row: Preview = {
    ...preview('20x20', 'a'),
    origin: 'o1',
    encodeSig: 's1',
    storageRef: { bucket: 'b', key: 'a', namespace: 'n' },
  };
  const reordered = { key: 'a', bucket: 'b', namespace: 'n' };
  assert.deepEqual(rowsNotKept([row], [{ ...row, storageRef: reordered }]), []);
  assert.deepEqual(
    rowsNotKept([row], [{ ...row, storageRef: reordered, encodeSig: 's2' }]),
    [{ identity: row.identity, fields: ['encodeSig'] }],
  );
  assert.deepEqual(
    rowsWithoutIdentity(
      [row],
      [{ ...row, storageRef: reordered, identity: 'its own form' }],
    ),
    [row.identity],
  );
});

test('a failed replace does not name as lost an upload the store holds with its keys in another order', async () => {
  const row: Preview = {
    ...preview('20x20', 'x'),
    storageRef: { bucket: 'b', key: 'held' },
  };
  const other: Preview = {
    ...preview('30x30', 'y'),
    storageRef: { bucket: 'b', key: 'lost' },
  };
  const { logger, logs } = recordingLogger();
  const recorder = new PreviewRecorder({
    catalog: new Catalog({ config }),
    logger,
    media: fakeMedia({
      load: async () => ({
        id: 'm1',
        original,
        previews: [{ ...row, storageRef: { key: 'held', bucket: 'b' } }],
      }),
      replacePreviews: async () => {
        throw new Error('the answer was lost');
      },
    }),
  });

  const result = await recorder.record('m1', scope, [row, other], {
    replacing: new Set([row.identity as string, other.identity as string]),
  });

  assert.ok(result.failure);
  const line = String(logs.error[0][0]);
  assert.match(line, /1 of 2 uploaded preview\(s\) are not recorded/);
  assert.match(line, /"lost"/);
  assert.doesNotMatch(line, /"held"/);
});
