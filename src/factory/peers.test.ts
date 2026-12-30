// Each child hides one optional package from import(), or every package under a prefix that ends
// in '/'. Installed SDKs in the parent process cannot conceal missing-peer paths.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

const runNode = promisify(execFile);
const href = (path: string) =>
  JSON.stringify(new URL(path, import.meta.url).href);
async function inChild(
  missing: string | undefined,
  body: string,
): Promise<Record<string, unknown>> {
  const { stdout } = await runNode(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    `
    import { registerHooks } from 'node:module';
    const missing = ${JSON.stringify(missing ?? null)};
    const resolved = [];
    registerHooks({ resolve(specifier, context, nextResolve) {
      resolved.push(specifier);
      if (specifier === missing || (missing?.endsWith('/') && specifier.startsWith(missing))) throw Object.assign(new Error("Cannot find package '" + specifier + "' imported from " + context.parentURL), { code: 'ERR_MODULE_NOT_FOUND' });
      return nextResolve(specifier, context);
    } });
    const { default: sharp } = await import('sharp');
    const { createResizer } = await import(${href('./createResizer.ts')});
    const fakes = await import(${href('../testHelpers/fakes.ts')});
    const { workUntil } = await import(${href('../testHelpers/work.ts')});
    const silent = fakes.silentLogger;
    const profiles = { thumb: { mode: 'inside', width: 16, formats: ['webp'] } };
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3366cc' } }).png().toBuffer();
    const errorOf = async (promise) => { try { await promise; return null; } catch (error) { return { code: error.code, message: error.message }; } };
    ${body}
  `,
  ]);
  return JSON.parse(stdout.trim().split('\n').at(-1) as string);
}
const WHERE = 'the config passed to createResizer()';

test('the ready factory rejects missing S3 storage support before returning an instance', async () => {
  const seen = await inChild(
    '@aws-sdk/client-s3',
    `
    const error = await errorOf(createResizer(
      { storage: { driver: 's3', bucketPublic: 'cdn' } },
      { profiles, media: fakes.docMedia(new Map()), logger: silent },
    ));
    console.log(JSON.stringify({ error }));
  `,
  );
  const error = seen.error as { code: string; message: string };
  assert.equal(error.code, 'RESIZE_PEER_MISSING');
  assert.ok(error.message.includes(`'s3' driver selected in ${WHERE}`));
  assert.ok(error.message.includes('@aws-sdk/client-s3'));
  assert.ok(!error.message.includes('@aws-sdk/s3-request-presigner'));
});

test('an S3Storage of the host loads without its SDK: publicUrl works, the first call that sends is RESIZE_PEER_MISSING, and the next tries again', async () => {
  const seen = await inChild(
    undefined,
    `
    let hidden = true;
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (hidden && specifier === '@aws-sdk/client-s3') throw Object.assign(new Error("Cannot find package '@aws-sdk/client-s3' imported from " + context.parentURL), { code: 'ERR_MODULE_NOT_FOUND' });
      return nextResolve(specifier, context);
    } });
    const { S3Storage } = await import(${href('../drivers/s3.ts')});
    const { buildLazyResizer } = await import(${href('./createResizer.ts')});
    const images = buildLazyResizer({}, { profiles, storage: () => new S3Storage({ bucketPublic: 'cdn', bucketPrivate: 'originals', region: 'eu-west-1' }), media: fakes.docMedia(new Map()), logger: silent });
    const ref = { bucket: 'cdn', key: 'a.webp' };
    const url = images.storage.publicUrl(ref);
    const read = images.read({ id: 'm1' }, ['thumb'])[0].status;
    const verify = await errorOf(images.verify());
    const upload = await errorOf(images.uploadOriginal({ body: png }));
    hidden = false;
    const fixed = await errorOf(images.storage.verify());
    console.log(JSON.stringify({ url, read, verify, upload, fixed }));
  `,
  );
  assert.equal(seen.url, 'https://cdn.s3.eu-west-1.amazonaws.com/a.webp');
  assert.equal(seen.read, 'unavailable');
  const verify = seen.verify as { code: string; message: string };
  assert.equal(verify.code, 'RESIZE_PEER_MISSING');
  assert.ok(
    verify.message.includes(
      "the 's3' driver selected in new S3Storage() requires missing optional peer `@aws-sdk/client-s3`",
    ),
    verify.message,
  );
  assert.equal((seen.upload as { code: string }).code, 'RESIZE_PEER_MISSING');
  assert.equal(seen.fixed, null);
});

test('missing presigner permits factory verification but signedUrl reports its own peer and checks the ref first', async () => {
  const seen = await inChild(
    '@aws-sdk/s3-request-presigner',
    `
    const { S3Storage } = await import(${href('../drivers/s3.ts')});
    const { S3Client } = await import('@aws-sdk/client-s3');
    const images = await createResizer(
      { storage: { driver: 's3', bucketPublic: 'cdn', region: 'us-east-1' } },
      { profiles, media: fakes.docMedia(new Map()), logger: silent },
    );
    const storage = new S3Storage({ bucketPublic: 'cdn', bucketPrivate: 'priv', client: new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'x', secretAccessKey: 'y' } }) });
    console.log(JSON.stringify({
      verify: await errorOf(images.verify()),
      signed: await errorOf(storage.signedUrl({ bucket: 'priv', key: 'a.jpg' }, 60)),
      refused: await errorOf(storage.signedUrl({ bucket: 'other', key: 'a.jpg' }, 60)),
    }));
  `,
  );
  assert.equal(seen.verify, null);
  const signed = seen.signed as { code: string; message: string };
  assert.equal(signed.code, 'RESIZE_PEER_MISSING');
  assert.match(
    signed.message,
    /signedUrl\(\) needs the optional peer `@aws-sdk\/s3-request-presigner`/,
  );
  assert.equal(
    (seen.refused as { code: string }).code,
    'RESIZE_S3_BUCKET_NOT_ALLOWED',
  );
});

test('a missing transitive presigner dependency remains the original error', async () => {
  const seen = await inChild(
    undefined,
    `
    const { S3Storage } = await import(${href('../drivers/s3.ts')});
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === '@aws-sdk/s3-request-presigner') throw Object.assign(new Error("Cannot find package '@smithy/deep' imported from the presigner"), { code: 'ERR_MODULE_NOT_FOUND' });
      return nextResolve(specifier, context);
    } });
    const storage = new S3Storage({ bucketPublic: 'cdn', bucketPrivate: 'priv' });
    console.log(JSON.stringify({ signed: await errorOf(storage.signedUrl({ bucket: 'priv', key: 'a.jpg' }, 60)) }));
  `,
  );
  const signed = seen.signed as { code: string; message: string };
  assert.equal(signed.code, 'ERR_MODULE_NOT_FOUND');
  assert.match(signed.message, /@smithy\/deep/);
});

test('the ready factory rejects a selected SQS queue without its SDK and names that queue', async () => {
  const seen = await inChild(
    '@aws-sdk/client-sqs',
    `
    const error = await errorOf(createResizer(
      { queues: { default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' } } },
      { profiles, storage: fakes.memoryStorage().storage, media: fakes.docMedia(new Map()), locks: fakes.memoryLocks(), logger: silent },
    ));
    // Without verify(), the first queued request reports it.
    const { SqsTaskQueue } = await import(${href('../drivers/sqs.ts')});
    const { Resizer } = await import(${href('../resizer.ts')});
    const media = fakes.docMedia(new Map([['m1', { id: 'm1', original: { storageRef: { key: 'o' }, sourceRevision: 'r', format: 'png', width: 64, height: 48 }, previews: [] }]]));
    const images = new Resizer({ profiles, storage: fakes.memoryStorage().storage, media, locks: fakes.memoryLocks(), logger: silent, tasks: new SqsTaskQueue({ queueUrl: 'https://sqs.example/resize' }) });
    const { issues } = await images.ensure('m1', 'thumb');
    console.log(JSON.stringify({ error, issues }));
  `,
  );
  assert.equal(
    (seen.issues as { reason: string }[])[0].reason,
    'RESIZE_PEER_MISSING',
  );
  const error = seen.error as { code: string; message: string };
  assert.equal(error.code, 'RESIZE_PEER_MISSING');
  assert.ok(
    error.message.includes(
      `'sqs' driver selected in \`queues.default\` in ${WHERE}`,
    ),
    error.message,
  );
  assert.ok(error.message.includes('@aws-sdk/client-sqs'));
});

test('the SQS package starts to load when the queue is built, not in the time limit of its first request', async () => {
  const [fromConfig, fromHost] = await Promise.all([
    inChild(
      undefined,
      `
      const { buildLazyResizer } = await import(${href('./createResizer.ts')});
      const asked = () => resolved.includes('@aws-sdk/client-sqs');
      const images = buildLazyResizer(
        { queues: { default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' } } },
        { profiles, storage: fakes.memoryStorage().storage, media: fakes.docMedia(new Map()), locks: fakes.memoryLocks(), logger: silent },
      );
      const before = asked();
      images.read({ id: 'm1' }, 'thumb');
      await new Promise((resolve) => setImmediate(resolve));
      console.log(JSON.stringify({ before, after: asked() }));
    `,
    ),
    inChild(
      undefined,
      `
      const { SqsTaskQueue } = await import(${href('../drivers/sqs.ts')});
      const asked = () => resolved.includes('@aws-sdk/client-sqs');
      const before = asked();
      new SqsTaskQueue({ queueUrl: 'https://sqs.example/resize' });
      await new Promise((resolve) => setImmediate(resolve));
      console.log(JSON.stringify({ before, after: asked() }));
    `,
    ),
  ]);
  assert.deepEqual(fromConfig, { before: false, after: true });
  assert.deepEqual(fromHost, { before: false, after: true });
});

test('local storage and the database queue work without the AWS packages, and ask for none', async () => {
  const seen = await inChild(
    '@aws-sdk/',
    `
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = await mkdtemp(join(tmpdir(), 'resize-peers-'));
    try {
      // The database parts are fakes: the proof is about the AWS packages, not about MongoDB.
      const { MongoDatabase } = await import(${href('../drivers/mongo/database.ts')});
      const docs = new Map();
      MongoDatabase.fromConfig = () => fakes.fakeDatabaseParts(fakes.docMedia(docs));
      const images = await createResizer({ storage: { driver: 'local', rootDir: join(root, 'public'), publicBaseUrl: '/media' }, database: { driver: 'mongo' }, queues: { default: { driver: 'database', idlePollMs: 5 } } }, { profiles, logger: silent });
      const original = await images.uploadOriginal({ body: png, visibility: 'private' });
      const media = { id: 'm1', original, previews: [] };
      docs.set('m1', media);
      const demand = (await images.ensure('m1', ['thumb'], { mode: 'queue' })).results;
      await workUntil({ resizers: [images], logger: silent }, () => media.previews.length === 1);
      console.log(JSON.stringify({ demand, read: images.read(media, ['thumb']), aws: resolved.filter((s) => s.startsWith('@aws-sdk/')) }));
    } finally { await rm(root, { recursive: true, force: true }); }
  `,
  );
  assert.equal((seen.demand as { status: string }[])[0].status, 'accepted');
  assert.equal((seen.read as { status: string }[])[0].status, 'ready');
  assert.deepEqual(seen.aws, []);
});
