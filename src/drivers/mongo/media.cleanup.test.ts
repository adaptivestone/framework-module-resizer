import assert from 'node:assert/strict';
import { test } from 'node:test';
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
