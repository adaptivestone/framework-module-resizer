import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

const runNode = promisify(execFile);

// Each process gets a fresh module cache, so installed SDKs elsewhere in the suite do not hide
// the missing-peer path. Resolution hooks leave node_modules and other implementers' files alone.
// The parts are built without the SDK; `verify` is the startup check and `call` the first call
// that sends something.
async function failedDriverImport(
  driver: 's3' | 'sqs',
  missing: string,
  code = 'ERR_MODULE_NOT_FOUND',
  message = `Cannot find package '${missing}' imported from driver`,
) {
  const { stdout } = await runNode(process.execPath, [
    '--experimental-strip-types',
    '--input-type=module',
    '-e',
    `
      import { registerHooks } from 'node:module';
      import { setAppInstance } from '@adaptivestone/framework/helpers/appInstance.js';
      import { FrameworkResizer } from ${JSON.stringify(new URL('./resizer.ts', import.meta.url).href)};
      import { makeResizeConfig } from ${JSON.stringify(new URL('../testHelpers/resizeConfig.ts', import.meta.url).href)};
      import { ResizeSetupError } from ${JSON.stringify(new URL('../errors.ts', import.meta.url).href)};
      const original = Object.assign(new Error(${JSON.stringify(message)}), { code: ${JSON.stringify(code)} });
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === ${JSON.stringify(missing)} && context.parentURL?.endsWith('/drivers/${driver}.ts')) {
            throw original;
          }
          return nextResolve(specifier, context);
        },
      });
      // S3 is the Resizer's own storage; an SQS queue is defined in src/config/resize.ts.
      const configs = {
        resize: ${driver === 'sqs' ? "{ queues: { default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' } } }" : '{}'},
        resizeListings: makeResizeConfig({
          storage: ${driver === 's3' ? "{ driver: 's3', bucketPublic: 'cdn' }" : "{ driver: 'local', rootDir: './media', publicBaseUrl: '/media' }"},
        }),
      };
      setAppInstance({
        getConfig: (name) => configs[name] ?? {},
        logger: { info() {}, warn() {}, error() {} },
      });
      const resizer = new FrameworkResizer({ configName: 'resizeListings' });
      const errorOf = async (run) => {
        try {
          await run();
          return { resolved: true };
        } catch (error) {
          return {
            setupError: error instanceof ResizeSetupError,
            code: error.code,
            message: error.message,
            sameError: error === original,
            sameCause: error.cause === original,
          };
        }
      };
      await resizer.ready();
      const ref = { bucket: 'cdn', key: 'a.webp' };
      console.log(JSON.stringify({
        ${driver === 's3' ? 'url: resizer.storage.publicUrl(ref),' : ''}
        verify: await errorOf(() => ${driver === 's3' ? 'resizer.verify()' : 'resizer.tasks.verify()'}),
        call: await errorOf(() => ${driver === 's3' ? 'resizer.storage.download(ref)' : "resizer.tasks.claim('default', 1000)"}),
      }));
    `,
  ]);
  return JSON.parse(stdout);
}

for (const [driver, peers, selectedIn] of [
  [
    's3',
    ['@aws-sdk/client-s3'],
    /in src\/config\/resizeListings\.ts \(or its resizeListings\.<NODE_ENV>\.ts override\)/,
  ],
  [
    'sqs',
    ['@aws-sdk/client-sqs'],
    /`queues\.default` in src\/config\/resize\.ts \(or its resize\.<NODE_ENV>\.ts override\)/,
  ],
] as const) {
  for (const peer of peers) {
    test(`${driver}: missing ${peer} names the config and installation remedy, in verify() and at the first call`, async () => {
      const seen = await failedDriverImport(driver, peer);
      if (driver === 's3') {
        assert.equal(seen.url, 'https://cdn.s3.us-east-1.amazonaws.com/a.webp');
      }
      for (const error of [seen.verify, seen.call]) {
        assert.equal(error.setupError, true);
        assert.equal(error.code, 'RESIZE_PEER_MISSING');
        assert.equal(error.sameCause, true);
        assert.match(error.message, selectedIn);
        assert.ok(error.message.includes(`'${driver}'`));
        assert.match(error.message, /install/);
        for (const required of peers) {
          assert.ok(error.message.includes(required));
        }
      }
    });
  }
}

test('unrelated missing packages and other import failures stay unchanged', async () => {
  const peer = '@aws-sdk/client-s3';
  await Promise.all(
    [
      [
        'ERR_MODULE_NOT_FOUND',
        "Cannot find package '@aws-sdk/credential-provider-node' imported from driver",
      ],
      ['ERR_MODULE_NOT_FOUND', 'Cannot find module /drivers/missing.ts'],
      ['ERR_MODULE_NOT_FOUND', `Cannot find module '${peer}/missing'`],
      ['ERR_INVALID_PACKAGE_CONFIG', `Cannot find package '${peer}'`],
    ].map(async ([code, message]) => {
      const { verify: error } = await failedDriverImport(
        's3',
        peer,
        code,
        message,
      );
      assert.equal(error.sameError, true);
      assert.equal(error.setupError, false);
      assert.equal(error.code, code);
      assert.equal(error.message, message);
    }),
  );
});
