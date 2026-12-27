import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BaseModel } from '@adaptivestone/framework/modules/BaseModel.js';
import mongoose from 'mongoose';
import { MongoTaskQueue } from '../drivers/mongo/taskQueue.ts';
import ResizeTaskModel from './ResizeTaskModel.ts';

// Tests MAY import mongoose (a devDep): the no-mongoose rule (01 · §16) is for the
// module's RUNTIME code only. Building a real mongoose.Schema is how we exercise the
// string type aliases + initHooks against the same engine the framework uses at runtime.

describe('ResizeTaskModel — literal extends (loader + codegen requirement)', () => {
  test('is a literal `class … extends BaseModel` (runtime instanceof check)', () => {
    // The framework loader registers the model only if `prototype instanceof BaseModel`
    // holds (server.ts). Importing the same BaseModel copy mirrors that check here.
    assert.equal(ResizeTaskModel.prototype instanceof BaseModel, true);
  });
});

describe('ResizeTaskModel.modelSchema — spec/08 §12 fields', () => {
  test('fileId is an ObjectId ref (this.fileRef), required', () => {
    const s = ResizeTaskModel.modelSchema;
    assert.equal(s.fileId.type, 'ObjectId');
    assert.equal(s.fileId.ref, 'File');
    assert.equal(s.fileId.required, true);
  });

  test('static fileRef defaults to File and drives fileId.ref', () => {
    assert.equal(ResizeTaskModel.fileRef, 'File');
    assert.equal(ResizeTaskModel.modelSchema.fileId.ref, 'File');
  });

  test('a subclass overriding static fileRef changes ref via this.fileRef (deep-review #7)', () => {
    class HostResizeTask extends ResizeTaskModel {
      static fileRef = 'Media';
    }
    assert.equal(HostResizeTask.modelSchema.fileId.ref, 'Media');
    // The base class is unaffected (the getter reads `this`, not a captured constant).
    assert.equal(ResizeTaskModel.modelSchema.fileId.ref, 'File');
  });

  test('pipeline is a String defaulting to "default"', () => {
    const p = ResizeTaskModel.modelSchema.pipeline;
    assert.equal(p.type, String);
    assert.equal(p.default, 'default');
  });

  test('resizer and queue are Strings defaulting to "default"', () => {
    const { resizer, queue } = ResizeTaskModel.modelSchema;
    assert.equal(resizer.type, String);
    assert.equal(resizer.default, 'default');
    assert.equal(queue.type, String);
    assert.equal(queue.default, 'default');
  });

  test('active is a Boolean defaulting to false; cooldownUntil is a Date; there is no requestKey', () => {
    const s = ResizeTaskModel.modelSchema;
    // A row is the gate only once add() sets it: rows from before the gate never are.
    assert.equal(s.active.type, Boolean);
    assert.equal(s.active.default, false);
    assert.equal(s.cooldownUntil.type, Date);
    assert.equal('default' in s.cooldownUntil, false);
    assert.equal('requestKey' in s, false);
  });

  test('status is the four-state enum defaulting to "pending"', () => {
    const st = ResizeTaskModel.modelSchema.status;
    assert.deepEqual(
      [...st.enum],
      ['pending', 'processing', 'completed', 'dead'],
    );
    assert.equal(st.default, 'pending');
  });

  test('attempts is a Number defaulting to 0', () => {
    const a = ResizeTaskModel.modelSchema.attempts;
    assert.equal(a.type, Number);
    assert.equal(a.default, 0);
  });

  test('previews carries the requested-variant shape with an open format string', () => {
    const item = ResizeTaskModel.modelSchema.previews[0];
    assert.deepEqual(Object.keys(item).sort(), [
      '_id',
      'format',
      'generation',
      'profile',
      'recipe',
      'sizeKey',
      'sourceRevision',
    ]);
    assert.equal(item._id, false);
    for (const field of [
      item.profile,
      item.sizeKey,
      item.format,
      item.recipe,
      item.sourceRevision,
      item.generation,
    ]) {
      assert.equal(field.type, String);
      assert.equal(field.required, true);
    }
    assert.equal(item.format.type, String);
    assert.equal(item.format.required, true);
    assert.equal('enum' in item.format, false);
  });

  test('a strict ejected model must preserve the entire queued profile', async () => {
    const schema = new mongoose.Schema({
      ...ResizeTaskModel.modelSchema,
      previews: [{ sizeKey: String, format: String }],
    });
    const queue = new MongoTaskQueue({ model: { schema } });
    await assert.rejects(queue.verify(), {
      code: 'RESIZE_MONGO_MODEL_OUTDATED',
      message:
        /previews\.profile.*previews\.recipe.*previews\.sourceRevision.*previews\.generation/,
    });
  });

  test('lease / timestamp / error fields are present', () => {
    const s = ResizeTaskModel.modelSchema;
    for (const k of [
      'availableAt',
      'leasedBy',
      'leaseToken',
      'leaseExpiresAt',
      'completedAt',
      'deadAt',
      'error',
    ]) {
      assert.ok(k in s, `missing field ${k}`);
    }
  });

  test('the package model declares startedAt and finishedAt', () => {
    const s = ResizeTaskModel.modelSchema;
    // A Date each, with no default: a new task has neither time.
    assert.equal(s.startedAt.type, Date);
    assert.equal('default' in s.startedAt, false);
    assert.equal(s.finishedAt.type, Date);
    assert.equal('default' in s.finishedAt, false);
    const schema = new mongoose.Schema(ResizeTaskModel.modelSchema);
    assert.equal(schema.path('startedAt')?.instance, 'Date');
    assert.equal(schema.path('finishedAt')?.instance, 'Date');
  });
});

describe('ResizeTaskModel.initHooks — the five indexes (spec/08 §12)', () => {
  // Build a real schema from modelSchema (string aliases resolve at runtime) and let
  // initHooks add its indexes, then assert the exact fields + options.
  const buildIndexes = () => {
    const schema = new mongoose.Schema(ResizeTaskModel.modelSchema);
    ResizeTaskModel.initHooks(schema);
    return schema.indexes();
  };
  const byFields = (
    indexes: ReturnType<mongoose.Schema['indexes']>,
    fields: Record<string, number>,
  ) => indexes.find(([f]) => JSON.stringify(f) === JSON.stringify(fields));

  test('adds exactly six indexes', () => {
    assert.equal(buildIndexes().length, 6);
  });

  test('completedAt TTL 86400 partial to status:completed', () => {
    const idx = byFields(buildIndexes(), { completedAt: 1 });
    assert.ok(idx);
    assert.deepEqual(idx[1], {
      expireAfterSeconds: 86400,
      partialFilterExpression: { status: 'completed' },
    });
  });

  test('deadAt TTL 2592000 partial to status:dead', () => {
    const idx = byFields(buildIndexes(), { deadAt: 1 });
    assert.ok(idx);
    assert.deepEqual(idx[1], {
      expireAfterSeconds: 2592000,
      partialFilterExpression: { status: 'dead' },
    });
  });

  test('{ queue:1, status:1, availableAt:1 } with no options (claim hot path)', () => {
    const idx = byFields(buildIndexes(), {
      queue: 1,
      status: 1,
      availableAt: 1,
    });
    assert.ok(idx);
    assert.deepEqual(idx[1], {});
    // The claim no longer orders by createdAt, and every claim filters by queue.
    const oldLeaseIndexes: Record<string, number>[] = [
      { queue: 1, status: 1, createdAt: 1 },
      { status: 1, createdAt: 1 },
    ];
    for (const old of oldLeaseIndexes) {
      assert.equal(byFields(buildIndexes(), old), undefined);
    }
  });

  test('availableAt defaults to the insert time', () => {
    assert.equal(ResizeTaskModel.modelSchema.availableAt.type, Date);
    assert.equal(ResizeTaskModel.modelSchema.availableAt.default, Date.now);
  });

  test('{ leaseExpiresAt:1 } partial to status:processing, NOT sparse', () => {
    const idx = byFields(buildIndexes(), { leaseExpiresAt: 1 });
    assert.ok(idx);
    assert.deepEqual(idx[1], {
      partialFilterExpression: { status: 'processing' },
    });
    // NOT sparse: a null leaseExpiresAt would not be excluded by a sparse index.
    assert.equal('sparse' in idx[1], false);
  });

  test('{ fileId:1, createdAt:-1 } with no options', () => {
    const idx = byFields(buildIndexes(), { fileId: 1, createdAt: -1 });
    assert.ok(idx);
    assert.deepEqual(idx[1], {});
  });

  test('{ resizer:1, fileId:1, pipeline:1, queue:1 } is unique among active rows', () => {
    const idx = byFields(buildIndexes(), {
      resizer: 1,
      fileId: 1,
      pipeline: 1,
      queue: 1,
    });
    assert.ok(idx);
    assert.deepEqual(idx[1], {
      unique: true,
      partialFilterExpression: { active: true },
    });
    assert.equal(
      byFields(buildIndexes(), { fileId: 1, pipeline: 1, requestKey: 1 }),
      undefined,
    );
  });
});

describe('ResizeTaskModel — §16 no-mongoose invariant', () => {
  test('the module source never imports mongoose', () => {
    const src = readFileSync(
      fileURLToPath(new URL('./ResizeTaskModel.ts', import.meta.url)),
      'utf8',
    );
    assert.doesNotMatch(src, /from ['"]mongoose['"]/);
  });
});

describe('ResizeTaskModel — full initialize() round-trip', () => {
  // A live initialize() + lease-shaped findOneAndUpdate smoke test needs
  // mongodb-memory-server (first run downloads a mongod binary) and more app wiring
  // than is reasonable at the model layer. Step 7's mongo-transport tests cover live
  // lease/complete/fail behavior against a real DB, so this is intentionally skipped.
  test('lease round-trip against a live DB', {
    skip: 'covered by step 7',
  }, () => {});
});
