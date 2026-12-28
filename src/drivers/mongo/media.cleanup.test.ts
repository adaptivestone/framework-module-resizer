import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupNow } from '../../helpers/cleanupClock.ts';
import { MongoMediaStore } from './media.ts';

test('cleanup selection needs no rotation write when the complete due batch fits', async () => {
  const now = new Date();
  const due = { id: 'due', resizer: 'r', ref: { key: 'old' }, notBefore: now };
  const media = new MongoMediaStore({
    model: {
      findById: async () => ({ previews: [], resizeCleanup: [due] }),
      findOneAndUpdate: async () => {
        assert.fail('a complete batch needs no rotation write');
      },
    },
  });
  assert.deepEqual(await media.pendingCleanup('m', 'r', now, 1), [due]);
  assert.deepEqual(
    await media.pendingCleanup('m', 'r', now, Number.MAX_SAFE_INTEGER),
    [due],
  );
  assert.deepEqual(await media.pendingCleanup('m', 'other', now, 1), []);
  assert.deepEqual(
    await media.pendingCleanup('m', 'r', new Date(now.getTime() - 1), 1),
    [],
  );
});

test('cleanup selection takes the server time, or the application clock when there is none', async () => {
  const at = (id: string, notBefore: number) => ({
    id,
    resizer: 'r',
    ref: { key: id },
    notBefore: new Date(notBefore),
  });
  const due = at('due', Date.now() - 1000);
  const later = at('later', Date.now() + 60_000);
  const pending = (aggregate?: () => Promise<unknown[]>, now = cleanupNow()) =>
    new MongoMediaStore({
      model: {
        aggregate,
        findById: async () => ({ previews: [], resizeCleanup: [due, later] }),
        findOneAndUpdate: async () => {
          assert.fail('a complete batch needs no rotation write');
        },
      },
    }).pendingCleanup('m', 'r', now, 10);
  const server = (offset: number) => async () => [
    { now: new Date(Date.now() + offset) },
  ];
  assert.deepEqual(await pending(server(120_000)), [due, later]);
  assert.deepEqual(await pending(server(-120_000)), []);
  // An explicit time wins. A model that cannot tell the time never stops a drain.
  assert.deepEqual(await pending(server(120_000), new Date()), [due]);
  assert.deepEqual(await pending(), [due]);
  assert.deepEqual(await pending(async () => []), [due]);
  assert.deepEqual(
    await pending(async () => {
      throw new Error('no aggregates here');
    }),
    [due],
  );
});
