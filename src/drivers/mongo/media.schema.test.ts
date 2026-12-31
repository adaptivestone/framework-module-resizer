import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMediaStore } from './media.ts';
import { resizeMediaSchemaFragment as fragment } from './mediaFragment.ts';

let sequence = 0;

function storeFor(fields: mongoose.SchemaDefinition): MongoMediaStore {
  const model = mongoose.model(
    `MediaSchemaCheck${sequence++}`,
    new mongoose.Schema(fields, { minimize: false }),
  );
  return new MongoMediaStore({ model });
}

test('verification rejects media fields Mongoose would discard or cast incorrectly', () => {
  const { storageRef: _ref, ...originalWithoutRef } = fragment.original;
  const { ref: _cleanupRef, ...cleanupWithoutRef } = fragment.resizeCleanup[0];
  const { previews: _previews, ...withoutPreviews } = fragment;
  const looseRow = new mongoose.Schema(
    { ...fragment.previews[0], identity: { value: String } },
    { strict: false },
  );
  const looseCleanup = new mongoose.Schema(
    { ...fragment.resizeCleanup[0], notBefore: { value: Date } },
    { strict: false },
  );
  const cases: Array<[string, mongoose.SchemaDefinition]> = [
    ['original.storageRef', { ...fragment, original: originalWithoutRef }],
    ['original', { ...fragment, original: [fragment.original] }],
    [
      'original.storageRef',
      { ...fragment, original: { ...fragment.original, storageRef: Date } },
    ],
    ['previews', withoutPreviews],
    ['previews', { ...fragment, previews: [String] }],
    ['previews', { ...fragment, previews: String }],
    ['resizeCleanup', { ...fragment, resizeCleanup: [String] }],
    ['resizeCleanup.ref', { ...fragment, resizeCleanup: [cleanupWithoutRef] }],
    ['resizeCleanup.notBefore', { ...fragment, resizeCleanup: [looseCleanup] }],
    ['previews.identity', { ...fragment, previews: [looseRow] }],
    [
      'resizeCleanup.notBefore',
      {
        ...fragment,
        resizeCleanup: [{ ...fragment.resizeCleanup[0], notBefore: String }],
      },
    ],
    [
      'resizeCleanup.resizer',
      {
        ...fragment,
        resizeCleanup: [{ ...fragment.resizeCleanup[0], resizer: Number }],
      },
    ],
    [
      'resizeCleanup.pipeline',
      {
        ...fragment,
        resizeCleanup: [{ ...fragment.resizeCleanup[0], pipeline: Number }],
      },
    ],
    [
      'resizeCleanup.id',
      {
        ...fragment,
        resizeCleanup: [{ ...fragment.resizeCleanup[0], id: Number }],
      },
    ],
    [
      'previews.storageRef',
      {
        ...fragment,
        previews: [{ ...fragment.previews[0], storageRef: Date }],
      },
    ],
    ...(['actualWidth', 'actualHeight'] as const).flatMap((key) =>
      [String, { value: Number }].map(
        (type): [string, mongoose.SchemaDefinition] => [
          `previews.${key}`,
          { ...fragment, previews: [{ ...fragment.previews[0], [key]: type }] },
        ],
      ),
    ),
  ];
  for (const [path, fields] of cases) {
    assert.throws(
      () => storeFor(fields).verify(),
      (error: unknown) =>
        error instanceof Error &&
        (error as Error & { code?: string }).code ===
          'RESIZE_MONGO_MEDIA_MODEL_OUTDATED' &&
        error.message.includes(path),
      path,
    );
  }
});

test('verification accepts the fragment, Mixed rows and nested locator schemas', () => {
  const locator = { key: String, bucket: String };
  const original = new mongoose.Schema(
    { ...fragment.original, storageRef: locator },
    { _id: false },
  );
  const rows = new mongoose.Schema(
    { ...fragment.previews[0], storageRef: locator },
    { _id: false },
  );
  const cleanup = new mongoose.Schema(
    { ...fragment.resizeCleanup[0], ref: locator },
    { _id: false },
  );
  const mixed = mongoose.Schema.Types.Mixed;
  for (const fields of [
    fragment,
    {
      ...fragment,
      previews: [
        Object.fromEntries(
          Object.entries(fragment.previews[0]).filter(
            ([key]) => key !== 'actualWidth' && key !== 'actualHeight',
          ),
        ),
      ],
    },
    {
      ...fragment,
      previews: [
        { ...fragment.previews[0], actualWidth: mixed, actualHeight: Number },
      ],
    },
    {
      ...fragment,
      previews: [
        {
          ...fragment.previews[0],
          actualWidth: mongoose.Schema.Types.Double,
          actualHeight: mongoose.Schema.Types.Int32,
        },
      ],
    },
    { ...fragment, original, previews: [rows], resizeCleanup: [cleanup] },
    {
      original: { type: mixed },
      previews: [mixed],
      resizeGenerations: { type: mixed },
      resizeCleanup: [mixed],
    },
    { ...fragment, previews: Array, resizeCleanup: Array },
    { ...fragment, previews: { type: mixed }, resizeCleanup: { type: mixed } },
    {
      ...fragment,
      original: { ...fragment.original, storageRef: String },
      previews: [{ ...fragment.previews[0], storageRef: String }],
      resizeCleanup: [{ ...fragment.resizeCleanup[0], ref: String }],
    },
  ]) {
    assert.doesNotThrow(() => storeFor(fields).verify());
  }
});

test('verification accepts model-shaped drivers without a schema', () => {
  const store = new MongoMediaStore({
    model: { findById: async () => null, findOneAndUpdate: async () => null },
  });
  assert.doesNotThrow(() => store.verify());
});
