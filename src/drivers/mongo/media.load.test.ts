// Loading must preserve hydrated documents and reject incomplete snapshots.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMediaStore } from './media.ts';
import { resizeMediaSchemaFragment } from './mediaFragment.ts';

function storeFor(doc: unknown): MongoMediaStore {
  return new MongoMediaStore({
    model: {
      findById: async () => doc,
      findOneAndUpdate: async () => null,
    },
  });
}

test('a legacy Mongo document gets the schema default and remains hydrated', async () => {
  const File = mongoose.model(
    'MediaLoadDefault',
    new mongoose.Schema(resizeMediaSchemaFragment, { minimize: false }),
  );
  const doc = File.hydrate({ _id: new mongoose.Types.ObjectId() });
  assert.ok(Array.isArray(doc.previews));
  assert.equal(doc.previews.length, 0);
  assert.equal(await storeFor(doc).loadMedia(String(doc._id)), doc);
});

test('a missing document is distinct from a missing or invalid previews field', async () => {
  assert.equal(await storeFor(null).loadMedia('m'), null);
  for (const doc of [
    { id: 'm' },
    { id: 'm', previews: null },
    { id: 'm', previews: {} },
  ]) {
    await assert.rejects(storeFor(doc).loadMedia('m'), {
      code: 'RESIZE_SETUP',
    });
  }
});

test('an excluded previews path cannot masquerade as an empty array', async () => {
  const File = mongoose.model(
    'MediaLoadExcluded',
    new mongoose.Schema(resizeMediaSchemaFragment, { minimize: false }),
  );
  const doc = File.hydrate(
    { _id: new mongoose.Types.ObjectId() },
    { previews: 0 },
  );
  doc.set('previews', []);
  assert.equal(doc.isSelected('previews'), false);
  await assert.rejects(storeFor(doc).loadMedia('m'), { code: 'RESIZE_SETUP' });
});
