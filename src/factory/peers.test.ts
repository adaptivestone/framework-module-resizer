// Each child hides one optional package from import(), and records resolved driver modules.
// Installed SDKs in the parent process cannot conceal missing-peer paths.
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
    const driverFiles = [];
    registerHooks({ resolve(specifier, context, nextResolve) {
      resolved.push(specifier);
      if (specifier === missing) throw Object.assign(new Error("Cannot find package '" + missing + "' imported from " + context.parentURL), { code: 'ERR_MODULE_NOT_FOUND' });
      const result = nextResolve(specifier, context);
      if (/\\/drivers\\/.*\\.ts$/.test(result.url)) driverFiles.push(result.url.replace(/^.*\\/src\\//, ''));
      return result;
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
      { profiles, storage: fakes.memoryStorage().storage, media: fakes.docMedia(new Map()), logger: silent },
    ));
    console.log(JSON.stringify({ error }));
  `,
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

test('local storage and the database queue load no AWS module', async () => {
  const seen = await inChild(
    undefined,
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
      console.log(JSON.stringify({ demand, read: images.read(media, ['thumb']), aws: resolved.filter((s) => s.startsWith('@aws-sdk/')), driverFiles }));
    } finally { await rm(root, { recursive: true, force: true }); }
  `,
  );
  assert.equal((seen.demand as { status: string }[])[0].status, 'accepted');
  assert.equal((seen.read as { status: string }[])[0].status, 'ready');
  assert.deepEqual(seen.aws, []);
  assert.deepEqual(
    (seen.driverFiles as string[]).filter(
      (file) => !file.startsWith('drivers/mongo/'),
    ),
    ['drivers/fs.ts', 'drivers/placement.ts'],
  );
});
