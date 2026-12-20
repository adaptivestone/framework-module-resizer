import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeExpectation } from './helpers/mediaRevision.ts';
import {
  describeRef,
  PreviewRecorder,
  rowsNotKept,
} from './previewRecorder.ts';
import { docMedia, fakeMedia } from './testHelpers/fakes.ts';
import type {
  MediaLike,
  Preview,
  PreviewScope,
  ResizeLogger,
} from './types.d.ts';

const scope: PreviewScope = { resizer: 'default', pipeline: 'default' };
const original = {
  storageRef: { key: 'o' },
  sourceRevision: 'source-a',
  width: 64,
  height: 48,
};
function preview(sizeKey: string, key: string): Preview {
  return {
    identity: `${scope.resizer}:${scope.pipeline}:${sizeKey}:jpeg`,
    storageRef: { key },
    resizer: scope.resizer,
    pipeline: scope.pipeline,
    sizeKey,
    format: 'jpeg',
    contentType: 'image/jpeg',
    sourceRevision: original.sourceRevision,
    generation: '0:0',
    profileStamp: 'profile-a',
  };
}
function recordingLogger() {
  const logs: Record<'info' | 'warn' | 'error', unknown[][]> = {
    info: [],
    warn: [],
    error: [],
  };
  const logger: ResizeLogger = {
    info: (...args) => {
      logs.info.push(args);
    },
    warn: (...args) => {
      logs.warn.push(args);
    },
    error: (...args) => {
      logs.error.push(args);
    },
  };
  return { logger, logs };
}
function fixture() {
  const doc: MediaLike = { id: 'm1', original: { ...original }, previews: [] };
  const media = docMedia(new Map([['m1', doc]]));
  const { logger, logs } = recordingLogger();
  return {
    doc,
    media,
    logger,
    logs,
    recorder: new PreviewRecorder({ media, logger }),
  };
}

test('record commits all rows and dimension backfill in one atomic command', async () => {
  const f = fixture();
  const mine = preview('@thumb', 'mine');
  const expectation = writeExpectation(f.doc, scope);
  const deadline = new Date(Date.now() + 1000);
  const result = await f.recorder.record('m1', [mine], {
    expectation,
    backfillDims: { width: 64, height: 48 },
    cleanup: { notBefore: deadline },
  });
  assert.equal(result.status, 'committed');
  assert.equal(result.stored[0], mine);
  assert.equal(f.media.commitCalls.length, 1);
  assert.deepEqual(f.media.commitCalls[0], {
    mediaId: 'm1',
    expected: expectation,
    rows: [mine],
    backfillDims: { width: 64, height: 48 },
    cleanup: { notBefore: deadline },
  });
});

test('record maps driver copies to original input rows and keeps the first duplicate identity', async () => {
  const f = fixture();
  const mine = preview('@thumb', 'mine');
  const duplicate = { ...mine, storageRef: { key: 'duplicate' } };
  f.media.commit = async () => ({
    status: 'committed',
    stored: [{ ...mine }],
    removed: [],
  });
  const result = await f.recorder.record('m1', [mine, duplicate], {
    expectation: writeExpectation(f.doc, scope),
  });
  assert.deepEqual(result.stored, [mine]);
  assert.equal(result.stored[0], mine);
});

for (const status of ['superseded', 'gone'] as const) {
  test(`record returns ${status} without publishing rows`, async () => {
    const media = fakeMedia({
      commit: async () => ({ status, stored: [], removed: [] }),
    });
    const { logger } = recordingLogger();
    const result = await new PreviewRecorder({ media, logger }).record(
      'm1',
      [preview('@thumb', 'mine')],
      { expectation: writeExpectation({ original }, scope) },
    );
    assert.deepEqual(result, { status, stored: [], removed: [] });
  });
}

for (const result of [
  undefined,
  { status: 'wrong', stored: [], removed: [] },
  { status: 'committed' },
  { status: 'committed', stored: [], removed: [] },
  { status: 'gone', stored: [preview('@thumb', 'mine')], removed: [] },
]) {
  test(`invalid atomic commit result is a named setup failure: ${JSON.stringify(result)}`, async () => {
    const f = fixture();
    f.media.commit = async () => result as never;
    const returned = await f.recorder.record(
      'm1',
      [preview('@thumb', 'mine')],
      { expectation: writeExpectation(f.doc, scope) },
    );
    assert.equal(
      (returned.failure?.error as { code?: string } | undefined)?.code,
      'RESIZE_MEDIA_COMMIT_RESULT_INVALID',
    );
    assert.deepEqual(returned.stored, []);
    assert.equal(returned.status, undefined);
  });
}

test('a rejected commit logs uploads as retained and preserves the original error', async () => {
  const f = fixture();
  const error = new Error('answer lost');
  f.media.commit = async () => {
    throw error;
  };
  const result = await f.recorder.record(
    'm1',
    [preview('@thumb', 'unconfirmed')],
    { expectation: writeExpectation(f.doc, scope) },
  );
  assert.equal(result.failure?.error, error);
  assert.match(String(f.logs.warn[0][0]), /keep uploaded.*unconfirmed/);
});

test('a detached record never starts a commit, including a dimension-only commit', async () => {
  const f = fixture();
  for (const rows of [[], [preview('@thumb', 'mine')]]) {
    const result = await f.recorder.record('m1', rows, {
      expectation: writeExpectation(f.doc, scope),
      detached: AbortSignal.abort(),
      backfillDims: { width: 64, height: 48 },
    });
    assert.equal(
      (result.failure?.error as { code?: string } | undefined)?.code,
      'RESIZE_WORKER_INCOMPLETE',
    );
  }
  assert.equal(f.media.commitCalls.length, 0);
});

// A row as the worker writes it: signed.
const signed = (sizeKey: string, key: string): Preview => ({
  ...preview(sizeKey, key),
  origin: 'o1',
  encodeSig: 'e1',
});

test('rowsNotKept: a row read back as written is kept, whatever else the store added or dropped', () => {
  const row: Preview = { ...signed('@thumb', 'a'), bytes: 5 };
  assert.deepEqual(rowsNotKept([row], [{ ...row, bytes: 6 }]), []);
});

test('rowsNotKept: no row under the ref raises nothing (a lagging reload, or a reshaped ref)', () => {
  const row = signed('@thumb', 'a');
  for (const back of [
    undefined,
    null,
    [],
    [signed('@thumb', 'other')],
    [{ ...row, encodeSig: 'x', storageRef: { key: 'a', extra: 1 } }],
  ]) {
    assert.deepEqual(rowsNotKept([row], back), []);
  }
});

test('rowsNotKept: names every field the row under the ref lost or changed, in one order', () => {
  const row = signed('@thumb', 'a');
  const { encodeSig: _sig, origin: _origin, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [{ ...back, format: 'webp' }]), [
    {
      identity: row.identity as string,
      fields: ['origin', 'encodeSig', 'format'],
    },
  ]);
});

test('rowsNotKept: one ref for two rows: each written row finds its own in the group', () => {
  const a = signed('@thumb', 'same');
  const b = signed('@article', 'same');
  assert.deepEqual(rowsNotKept([a, b], [a, b]), []);
  // The first row under the ref is another size key's: comparing with it alone is a false alarm.
  assert.deepEqual(rowsNotKept([b], [a, b]), []);
});

test('rowsNotKept: one ref for two rows, one lost a field: that row and that field, from the closest row of the group', () => {
  const a = signed('@thumb', 'same');
  const b = signed('@article', 'same');
  const { encodeSig: _sig, ...lost } = b;
  assert.deepEqual(rowsNotKept([a, b], [a, lost]), [
    { identity: b.identity as string, fields: ['encodeSig'] },
  ]);
});

test('rowsNotKept: a read-back row without a ref, and a ref JSON cannot encode, do not throw', () => {
  const big: Preview = { ...signed('@thumb', 'a'), storageRef: { n: 1n } };
  const noRef = { sizeKey: '@thumb' } as Preview;
  assert.deepEqual(rowsNotKept([big], [noRef, big]), []);
});

test('rowsNotKept: a read finds a row by its resizer and pipeline', () => {
  const row: Preview = {
    ...signed('@thumb', 'a'),
    resizer: 'listings',
    pipeline: 'x',
  };
  const { resizer: _r, pipeline: _p, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [back]), [
    { identity: row.identity as string, fields: ['resizer', 'pipeline'] },
  ]);
  const { resizer: _d, pipeline: _e, ...plain } = signed('@thumb', 'b');
  assert.deepEqual(rowsNotKept([signed('@thumb', 'b')], [plain]), []);
});

test('rowsNotKept: a row that lost its contentType cannot be served, so it is named', () => {
  const row = signed('@thumb', 'a');
  const { contentType: _type, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [back as Preview]), [
    { identity: row.identity as string, fields: ['contentType'] },
  ]);
});

test("rowsNotKept: a contentType in the store's own form still serves the row, so only losing it counts", () => {
  const row = signed('@thumb', 'a');
  assert.deepEqual(
    rowsNotKept([row], [{ ...row, contentType: 'IMAGE/JPEG' }]),
    [],
  );
  assert.deepEqual(rowsNotKept([row], [{ ...row, contentType: '' }]), [
    { identity: row.identity as string, fields: ['contentType'] },
  ]);
});

test('rowsNotKept: a missing or rewritten identity is a required-field violation', () => {
  const row = signed('@thumb', 'same');
  for (const identity of [undefined, null, 'changed']) {
    assert.deepEqual(rowsNotKept([row], [{ ...row, identity } as Preview]), [
      { identity: row.identity as string, fields: ['identity'] },
    ]);
  }
});

test('rowsNotKept: a shared ref is matched by the complete variant address', () => {
  const a = signed('@thumb', 'same');
  const b = signed('@article', 'same');
  assert.deepEqual(rowsNotKept([a, b], [a, b]), []);
  const { encodeSig: _sig, ...lost } = b;
  assert.deepEqual(rowsNotKept([b], [a, lost as Preview]), [
    { identity: b.identity as string, fields: ['encodeSig'] },
  ]);
});

test('rowsNotKept: a row that comes back without a storageRef, every compared field as written, names storageRef', () => {
  const row = signed('@thumb', 'a');
  const { storageRef: _ref, ...back } = row;
  assert.deepEqual(rowsNotKept([row], [back as Preview]), [
    { identity: row.identity as string, fields: ['storageRef'] },
  ]);
  assert.deepEqual(
    rowsNotKept([row], [{ ...back, storageRef: null } as unknown as Preview]),
    [{ identity: row.identity as string, fields: ['storageRef'] }],
  );
  // Another row's: a read would not take it for this one.
  const { storageRef: _other, ...another } = signed('@article', 'b');
  assert.deepEqual(rowsNotKept([row], [another as Preview]), []);
  // The row is there under its ref: nothing was lost.
  assert.deepEqual(rowsNotKept([row], [back as Preview, row]), []);
});

test('rowsNotKept: where matching by storageRef stops, as the docs state it', () => {
  const row = signed('@thumb', 'a');
  const {
    storageRef: _ref,
    resizer: _resizer,
    pipeline: _pipeline,
    identity: _identity,
    ...lostWithDefaults
  } = row;
  // Losing both identity and ref leaves no reliable association; worker coverage detects the missing row.
  assert.deepEqual(rowsNotKept([row], [lostWithDefaults as Preview]), []);
  // Lost with encodeSig: no row is under the ref, and the row without one differs, so it escapes.
  const { storageRef: _ref2, encodeSig: _sig, ...lostWithSig } = row;
  assert.deepEqual(rowsNotKept([row], [lostWithSig as Preview]), []);
  // Changed to another value, with nothing left under the old ref: it escapes.
  assert.deepEqual(
    rowsNotKept([row], [{ ...row, storageRef: { key: 'z' } }]),
    [],
  );
  // Two rows' refs swapped: the row now under each old ref differs in sizeKey, so both are caught.
  const other = signed('@article', 'b');
  assert.deepEqual(
    rowsNotKept(
      [row, other],
      [
        { ...row, storageRef: other.storageRef },
        { ...other, storageRef: row.storageRef },
      ],
    ),
    [
      { identity: row.identity as string, fields: ['sizeKey', 'identity'] },
      { identity: other.identity as string, fields: ['sizeKey', 'identity'] },
    ],
  );
});

test('rowsNotKept: an old row without a ref, of the same size and format, is not this row: it has no signatures', () => {
  const row = signed('@thumb', 'a');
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

for (const field of ['format', 'pipeline'] as const) {
  test(`rowsNotKept: one ref for two rows, one lost ${field}: a tie with the other size key's row goes to the row of this identity`, () => {
    const scoped = (sizeKey: string): Preview => ({
      ...signed(sizeKey, 'same'),
      pipeline: 'x',
      identity: `default:x:${sizeKey}:jpeg`,
    });
    const a = scoped('@thumb');
    const b = scoped('@article');
    const { [field]: _lost, ...lost } = b;
    // Each differs in one field a read uses, and the other size key's row comes first.
    assert.deepEqual(rowsNotKept([b], [a, lost as Preview]), [
      { identity: b.identity as string, fields: [field] },
    ]);
  });
}

test('rowsNotKept: the same-identity row wins when the shared ref holds another variant', () => {
  const a = signed('@thumb', 'same');
  const b = signed('@article', 'same');
  const { format: _format, ...lost } = b;
  assert.deepEqual(rowsNotKept([b], [a, lost as Preview]), [
    { identity: b.identity as string, fields: ['format'] },
  ]);
});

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
  const row = signed('@thumb', 'a');
  const hostile = { ...signed('@article', 'b'), storageRef: hostileRef() };
  assert.deepEqual(rowsNotKept([row], [hostile, row]), []);

  // A written row with that ref cannot be judged, whatever came back with it.
  const written = { ...row, storageRef: hostileRef() };
  const { encodeSig: _sig, ...lost } = written;
  assert.deepEqual(rowsNotKept([written], [lost as Preview, hostile]), []);
});

test('two refs JSON cannot encode are not one locator: an unrelated row raises nothing', () => {
  const row: Preview = { ...signed('@thumb', 'a'), storageRef: { n: 1n } };
  const other: Preview = { ...signed('@article', 'b'), storageRef: { n: 2n } };
  assert.deepEqual(rowsNotKept([row], [other]), []);
});

test('a throwing identity getter: an unrelated row, and a row under the written ref, raise nothing', () => {
  const row = signed('@thumb', 'a');
  const unrelated = throwing(signed('@article', 'b'), 'identity');
  const under = throwing(row, 'identity');
  for (const back of [[unrelated, row], [under], [unrelated]]) {
    assert.deepEqual(rowsNotKept([row], back), []);
  }
});

test('a row whose compared field throws is skipped; the rows beside it still decide', () => {
  const row = signed('@thumb', 'a');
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
    ...preview('@thumb', 'a'),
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
});
