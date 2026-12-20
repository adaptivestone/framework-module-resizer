import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import {
  resizeMediaPaths,
  resizeMediaSchemaFragment,
} from './mediaFragment.ts';

// mongoose is a devDep here (the no-mongoose rule is for runtime module code — 01 · §16);
// building a real Schema from the spread fragment is the point of the smoke test.

describe('resizeMediaPaths', () => {
  test('lists the fields profile reads need', () => {
    assert.deepEqual(resizeMediaPaths, [
      'original',
      'previews',
      'resizeGenerations',
    ]);
  });
});

describe('resizeMediaSchemaFragment — shape', () => {
  test('exposes `original` + `previews` keys', () => {
    assert.ok('original' in resizeMediaSchemaFragment);
    assert.ok('previews' in resizeMediaSchemaFragment);
  });

  test('original carries the documented Original leaf fields', () => {
    const o = resizeMediaSchemaFragment.original;
    for (const k of [
      'storageRef',
      'sourceRevision',
      'format',
      'size',
      'contentType',
      'width',
      'height',
    ]) {
      assert.ok(k in o, `missing original.${k}`);
    }
  });

  test('previews[0] carries the full Preview leaf fields', () => {
    const p = resizeMediaSchemaFragment.previews[0];
    for (const k of [
      'storageRef',
      'sourceRevision',
      'generation',
      'profileStamp',
      'identity',
      'resizer',
      'pipeline',
      'sizeKey',
      'actualWidth',
      'actualHeight',
      'format',
      'contentType',
      'bytes',
      'createdAt',
      'origin',
      'encodeSig',
    ]) {
      assert.ok(k in p, `missing previews.${k}`);
    }
  });

  test('preview rows expose only profile identity and rendered dimensions', () => {
    const p = resizeMediaSchemaFragment.previews[0];
    for (const obsolete of [
      'filters',
      'requestedWidth',
      'requestedHeight',
      'fit',
    ]) {
      assert.equal(obsolete in p, false);
    }
    assert.equal(p.profileStamp.type, String);
    assert.equal(p.actualWidth.type, Number);
    assert.equal(p.actualHeight.type, Number);
  });

  test('leaf types are the expected global constructors / string alias', () => {
    assert.equal(resizeMediaSchemaFragment.original.storageRef.type, 'Mixed');
    assert.equal(resizeMediaSchemaFragment.original.width.type, Number);
    assert.equal(resizeMediaSchemaFragment.previews[0].resizer.type, String);
    assert.equal(resizeMediaSchemaFragment.previews[0].pipeline.type, String);
    assert.equal(resizeMediaSchemaFragment.previews[0].identity.type, String);
    assert.equal(resizeMediaSchemaFragment.previews[0].bytes.type, Number);
    assert.equal(resizeMediaSchemaFragment.previews[0].createdAt.type, Date);
    assert.equal(resizeMediaSchemaFragment.previews[0].origin.type, String);
    assert.equal(resizeMediaSchemaFragment.previews[0].encodeSig.type, String);
    assert.equal(
      resizeMediaSchemaFragment.previews[0].storageRef.type,
      'Mixed',
    );
  });
});

describe('resizeMediaSchemaFragment — host usage', () => {
  test('spreads into a plain object without error', () => {
    const merged = { existing: { type: String }, ...resizeMediaSchemaFragment };
    assert.ok(merged.original);
    assert.ok(merged.previews);
    assert.ok(merged.existing);
  });

  test('compiles as a mongoose.Schema when spread into modelSchema', () => {
    const schema = new mongoose.Schema({ ...resizeMediaSchemaFragment });
    // `previews` is a real subdocument-array path; nested `original` is addressed by leaf.
    assert.ok(schema.path('previews'));
    assert.ok(schema.path('original.width'));
    assert.ok(schema.path('original.storageRef'));
    assert.ok(schema.path('previews.storageRef'));
    // The database checks this path at startup: strict mode would strip an unknown one.
    assert.ok(schema.path('previews.identity'));
    assert.ok(schema.path('previews.origin'));
    assert.ok(schema.path('previews.encodeSig'));
    assert.equal(
      (schema.path('previews.createdAt') as { instance?: string }).instance,
      'Date',
    );
    assert.equal(schema.path('original.key'), undefined);
    assert.equal(schema.path('original.bucket'), undefined);
  });
});

describe('resizeMediaSchemaFragment — preview rows', () => {
  test('keep the default _id: the fragment declares none, and the compiled rows have an automatic ObjectId', () => {
    assert.equal('_id' in resizeMediaSchemaFragment.previews[0], false);
    const schema = new mongoose.Schema({ ...resizeMediaSchemaFragment });
    const rows = schema.path('previews') as unknown as {
      schema: mongoose.Schema;
    };
    const id = rows.schema.path('_id') as unknown as {
      instance: string;
      options: { auto?: boolean };
    };
    assert.equal(id.instance, 'ObjectId');
    assert.equal(id.options.auto, true);
    assert.ok(rows.schema.path('identity'));
  });
});

describe('resizeMediaSchemaFragment — §15/§16 no-import invariant', () => {
  test('the fragment source is import-free (no mongoose, no framework)', () => {
    const src = readFileSync(
      fileURLToPath(new URL('./mediaFragment.ts', import.meta.url)),
      'utf8',
    );
    assert.doesNotMatch(src, /\bfrom ['"]mongoose['"]/);
    // A plain POJO with zero real import statements (the `import …` in the usage note
    // is a `//`-prefixed comment line, so it never begins a line).
    assert.doesNotMatch(src, /^import\b/m);
  });
});
