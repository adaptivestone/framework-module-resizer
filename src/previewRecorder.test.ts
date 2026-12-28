import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeExpectation } from './helpers/mediaRevision.ts';
import { describeRef, PreviewRecorder } from './previewRecorder.ts';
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
