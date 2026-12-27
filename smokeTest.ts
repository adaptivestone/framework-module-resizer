// Packaging smoke test — pairs with .github/workflows/packaging.yml.
//
// Builds dist, packs the tarball, installs it into a THROWAWAY consumer (os.tmpdir) and
// verifies the PUBLISHED package — not the TS source the `npm test` suite runs against.
// It catches dist-only breakage (rewritten relative import paths, the exports map, the
// bin) that the source suite can't see, and locks in the module's designed "loud failure"
// contract: importing the AWS-backed subpaths without their optional-peer SDKs must throw
// a module-not-found error that names the missing SDK.
//
// Repo tooling (like preBuild.ts / postBuild.ts): plain TS, run with type-stripping via
// `node smokeTest.ts` (the `smoke` npm script). Top-level await, no test framework. It is
// a ROOT file (outside tsconfig's `src` rootDir, same as preBuild/postBuild): biome lints
// it, and `tsconfig.tests.json` type-checks it.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  readFileSync(join(ROOT, 'package.json'), 'utf8'),
) as { name: string; version: string };

// --- consumer-side assertion scripts (plain ESM, run in the consumer's resolution context).
// Kept template-literal-safe: single quotes + string concatenation only, no backticks / ${}.
const CHECK_CORE = `import assert from 'node:assert/strict';

const PKG = '@adaptivestone/framework-module-resize';

// (a) main entry: exactly the expected runtime exports, and no driver class leaks into it.
const mod = await import(PKG);
const expected = [
  'formatPictureUrls',
  'hasOriginal',
  'ResizeError',
  'ResizeSetupError',
  'ResizeConfigError',
  'ResizeMediaError',
  'ResizeStorageError',
  'ResizeSecurityError',
  'ResizeGenerateError',
  'ResizeNoOriginalError',
  'ResizeOriginalError',
  'getResizer',
  'Resizer',
  'LockStore',
  'MediaStore',
  'ResizeStorage',
  'SourceDecoder',
  'ImageEngine',
  'SharpEngine',
  'TaskQueue',
  'RoutingTaskQueue',
  'carrierOf',
  'createResizer',
  'resetResizerForTests',
  'runWorker',
  'rasterToSharp',
  'sharpToRaster',
  'LogMetrics',
  'NoopMetrics',
  'ResizeMetrics',
];
for (const name of expected) {
  assert.ok(name in mod, 'main entry missing export: ' + name);
}
const actual = Object.keys(mod).filter((k) => k !== 'default');
assert.equal(
  actual.length,
  expected.length,
  'main entry export count drift: got ' + actual.length + ' expected ' + expected.length,
);
assert.deepEqual([...actual].sort(), [...expected].sort(), 'main entry export surface drift');
for (const driver of [
  'MongoMediaStore',
  'MongoLockStore',
  'MongoTaskQueue',
  'mongoParts',
  'MongoDatabase',
  'SqsTaskQueue',
  'S3Storage',
  'LocalFsStorage',
  'FrameworkMediaStore',
  'FrameworkLockStore',
  'createResizeModels',
  'ResizeTaskModel',
  'ResizeWorker',
  'runResizeWorker',
  'FrameworkResizer',
  'createSqsHandler',
]) {
  assert.ok(!(driver in mod), 'driver/adapter must stay subpath-only, not on main entry: ' + driver);
}
assert.equal(
  'prepareQueue' in mod.Resizer.prototype,
  false,
  'Resizer.prototype.prepareQueue must not exist at runtime',
);
console.log('  ok  main entry: ' + expected.length + ' core exports, no driver leakage');
console.log('  ok  Resizer has no runtime queue preparation API');

// (b) optional AWS-backed subpaths must FAIL loudly (module-not-found naming the SDK).
const optional = [
  ['/drivers/sqs.js', '@aws-sdk/client-sqs'],
  ['/drivers/s3.js', '@aws-sdk/client-s3'],
];
for (const [sub, sdk] of optional) {
  let err = null;
  try {
    await import(PKG + sub);
  } catch (e) {
    err = e;
  }
  assert.ok(err, sub + ' should FAIL to import while its SDK is absent');
  assert.equal(err.code, 'ERR_MODULE_NOT_FOUND', sub + ' wrong error code: ' + err.code);
  assert.ok(
    String(err.message).includes(sdk),
    sub + ' error should name ' + sdk + ', got: ' + err.message,
  );
  console.log('  ok  ' + sub + ' fails loudly (missing ' + sdk + ')');
}

// (c) always-safe subpaths import successfully.
const safe = [
  ['/drivers/mongo.js', 'mongoParts'],
  ['/drivers/mongo.js', 'MongoMediaStore'],
  ['/drivers/mongo.js', 'MongoLockStore'],
  ['/drivers/mongo.js', 'MongoTaskQueue'],
  ['/drivers/mongo.js', 'MongoDatabase'],
  ['/drivers/mongo.js', 'createResizeModels'],
  ['/drivers/mongo.js', 'resizeMediaSchemaFragment'],
  ['/drivers/mongo.js', 'resizeMediaPaths'],
  ['/drivers/fs.js', 'LocalFsStorage'],
  ['/framework.js', 'FrameworkMediaStore'],
  ['/framework.js', 'FrameworkLockStore'],
  ['/framework.js', 'ResizeTaskModel'],
  ['/framework/ResizeTaskModel.js', 'default'],
  ['/framework.js', 'ResizeWorker'],
  ['/framework.js', 'FrameworkResizer'],
  ['/framework.js', 'runResizeWorker'],
  ['/framework.js', 'resizeMediaSchemaFragment'],
  ['/framework.js', 'resizeMediaPaths'],
  ['/framework.js', 'defaultFrameworkResizeConfig'],
  ['/framework.js', 'defaultWorkerOptions'],
  ['/lambda.js', 'createSqsHandler'],
];
for (const [sub, exp] of safe) {
  const m = await import(PKG + sub);
  assert.ok(exp in m, sub + ' should export ' + exp);
  console.log('  ok  ' + sub + ' imports (exports ' + exp + ')');
}
const taskModel = await import(PKG + '/framework/ResizeTaskModel.js');
const framework = await import(PKG + '/framework.js');
const expectedFramework = [
  'FrameworkLockStore',
  'FrameworkMediaStore',
  'FrameworkResizer',
  'ResizeTaskModel',
  'ResizeWorker',
  'defaultFrameworkResizeConfig',
  'defaultWorkerOptions',
  'resizeMediaPaths',
  'resizeMediaSchemaFragment',
  'runResizeWorker',
];
assert.deepEqual(
  Object.keys(framework).sort(),
  [...expectedFramework].sort(),
  'framework entry export surface drift',
);
assert.strictEqual(taskModel.default, framework.ResizeTaskModel);
const { MongoTaskQueue, MongoMediaStore, MongoLockStore } = await import(
  PKG + '/drivers/mongo.js'
);
for (const Driver of [MongoTaskQueue, MongoMediaStore, MongoLockStore]) {
  assert.equal(
    'prepare' in Driver.prototype,
    false,
    Driver.name + '.prototype.prepare must not exist at runtime',
  );
}
console.log(
  '  ok  MongoTaskQueue, MongoMediaStore and MongoLockStore have no runtime preparation methods',
);
`;

// Runs in a consumer installed WITHOUT peer dependencies (no @adaptivestone/framework, no
// mongoose): the main entry, the config, the fs and Mongo drivers and the lambda entry must load, a
// custom driver extends a contract class, and a core Resizer must work.
const CHECK_FRAMEWORK_FREE = `import assert from 'node:assert/strict';

const PKG = '@adaptivestone/framework-module-resize';
const mod = await import(PKG);
const { default: defaultResizeConfig } = await import(PKG + '/config/resize.js');
const resizer = new mod.Resizer({
  config: defaultResizeConfig,
  logger: { info() {}, warn() {}, error() {} },
  storage: { download: async () => Buffer.alloc(0), upload: async () => ({}), publicUrl: () => '' },
  // A plain object of the contract's shape works as well as a subclass.
  media: {
    loadMedia: async () => null,
    commit: async () => ({ status: 'gone', stored: [], removed: [] }),
    invalidatePreviews: async () => ({ status: 'gone', generations:{}, removed: [] }),
  },
});
assert.equal(resizer.name, 'default');
await resizer.ready();
const mongo = await import(PKG + '/drivers/mongo.js');
const fs = await import(PKG + '/drivers/fs.js');
class MemoryMedia extends mod.MediaStore {
  async loadMedia() { return null; }
  async commit() { return { status: 'gone', stored: [], removed: [] }; }
  async invalidatePreviews() { return { status:'gone', generations:{}, removed:[] }; }
}
class MemoryLocks extends mod.LockStore {
  async acquire() { return true; }
  async extend() { return true; }
  async release() { return true; }
}
const custom = new mod.Resizer({
  name: 'drivers',
  config: defaultResizeConfig,
  logger: { info() {}, warn() {}, error() {} },
  storage: new fs.LocalFsStorage({ rootDir: './var/media', publicBaseUrl: '/media' }),
  media: new MemoryMedia(),
  locks: new MemoryLocks(),
});
await custom.ready();
new mongo.MongoMediaStore({ model: { findById: async () => null, findOneAndUpdate: async () => null } });
new mongo.MongoLockStore({
  model: {
    create: async () => ({}),
    updateOne: async () => ({ matchedCount: 0 }),
    deleteOne: async () => ({ deletedCount: 0 }),
  },
});
assert.equal(typeof mongo.mongoParts, 'function');
assert.equal(typeof mongo.MongoDatabase.fromConfig, 'function');
assert.equal(typeof fs.LocalFsStorage.fromConfig, 'function');
console.log('  ok  drivers/fs.js and drivers/mongo.js load without mongoose; custom drivers extend MediaStore and LockStore');
const lambda = await import(PKG + '/lambda.js');
assert.equal(typeof lambda.createSqsHandler, 'function');
console.log('  ok  lambda.js loads with no peer at all: no framework, no mongoose, no AWS SDK');
// createResizer builds the local storage through its built-in driver, imported on first use.
const factory = await mod.createResizer(
  { storage: { driver: 'local', rootDir: './var/factory', publicBaseUrl: '/factory' } },
  { name: 'factory', media: new MemoryMedia(), logger: { info() {}, warn() {}, error() {} } },
);

assert.equal(factory.storage.constructor.name, 'LocalFsStorage');
assert.equal(factory.config.encode.formats.webp.quality, 82);
// Without the AWS SDK, an s3 section is RESIZE_PEER_MISSING naming the package, not a crash.
const s3Factory = mod.createResizer(
  { storage: { driver: 's3', bucketPublic: 'cdn' } },
  { name: 's3Factory', media: new MemoryMedia(), logger: { info() {}, warn() {}, error() {} } },
);
let peerErr = null;
try {
  await s3Factory;
} catch (e) {
  peerErr = e;
}
assert.ok(peerErr, 'an s3 storage without its SDK should fail first use');
assert.equal(peerErr.code, 'RESIZE_PEER_MISSING');
assert.ok(String(peerErr.message).includes('@aws-sdk/client-s3'));
console.log('  ok  createResizer builds the local storage, and names the missing AWS SDK for s3');
let frameworkErr = null;
try {
  await import(PKG + '/framework.js');
} catch (e) {
  frameworkErr = e;
}
assert.ok(frameworkErr, '…/framework.js needs @adaptivestone/framework and should fail without it');
console.log('  ok  main entry loads and a core Resizer works without @adaptivestone/framework');
`;

const CHECK_AWS = `import assert from 'node:assert/strict';

const PKG = '@adaptivestone/framework-module-resize';

const sqs = await import(PKG + '/drivers/sqs.js');
assert.equal(typeof sqs.SqsTaskQueue, 'function', 'SqsTaskQueue should be a class');
const s3 = await import(PKG + '/drivers/s3.js');
assert.equal(typeof s3.S3Storage, 'function', 'S3Storage should be a class');
console.log('  ok  sqs + s3 subpaths import; SqsTaskQueue + S3Storage are classes');

// This install has no presigner, so the import above shows no static import of it came back, and
// this is a real module-not-found from Node, not a test hook's copy of its wording.
assert.throws(
  () => import.meta.resolve('@aws-sdk/s3-request-presigner'),
  { code: 'ERR_MODULE_NOT_FOUND' },
  'this step must run without the presigner',
);
const storage = new s3.S3Storage({ bucketPublic: 'cdn', bucketPrivate: 'priv', region: 'us-east-1' });
await assert.rejects(storage.signedUrl({ bucket: 'priv', key: 'a.jpg' }, 60), (err) => {
  assert.equal(err.code, 'RESIZE_PEER_MISSING');
  assert.ok(err.message.includes('@aws-sdk/s3-request-presigner'));
  return true;
});
console.log('  ok  without the presigner the s3 subpath loads, and signedUrl rejects with RESIZE_PEER_MISSING');
`;

// Compiled inside the throwaway consumer so package resolution and declarations come from the
// installed tarball. These imports intentionally avoid the optional AWS-backed subpaths.
const CHECK_TYPES = `import { Resizer } from '@adaptivestone/framework-module-resize';
import {
  type CreateResizerOptions,
  createResizer,
  type DriverRegistry,
  type InvalidateOpts,
  LockStore,
  type MediaInput,
  type ResizeStorage,
  MediaStore,
  NoopMetrics,
  type QueueConfig,
  type QueueDriver,
  type ResizerConfig,
  type StorageDriver,
  type StorageRef,
  type TaskQueue,
} from '@adaptivestone/framework-module-resize';
import {
  defaultFrameworkResizeConfig,
  defaultWorkerOptions,
  FrameworkLockStore,
  FrameworkMediaStore,
  FrameworkResizer,
  type FrameworkResizeConfig,
} from '@adaptivestone/framework-module-resize/framework.js';
import ResizeTaskModel from '@adaptivestone/framework-module-resize/framework/ResizeTaskModel.js';
import { createSqsHandler, type SqsHandler } from '@adaptivestone/framework-module-resize/lambda.js';

// Push delivery: the handler file's one line. Importing the entry needs no AWS SDK and no AWS types.
export const pushHandler: SqsHandler = createSqsHandler();

// The scaffold imports the defining model file so framework codegen can detect its ancestor.
class ResizeTask extends ResizeTaskModel {}
void ResizeTask;

// The scaffolded config with its worker switched on must stay a complete config.
const hostConfig = {
  ...defaultFrameworkResizeConfig,
  mediaModelName: 'File',
  storage: { driver: 'local', rootDir: './var/media', publicBaseUrl: '/media' },
  queue: 'default',
  queues: { default: { driver: 'database' } },
  worker: { ...defaultWorkerOptions, enabled: true },
} satisfies FrameworkResizeConfig;
// A second Resizer's own file: its queue is a name defined in resize.ts.
const listingsConfig = {
  ...defaultFrameworkResizeConfig,
  mediaModelName: 'Listing',
  storage: { driver: 'local', rootDir: './var/listings', publicBaseUrl: '/listings' },
  queue: 'bulk',
} satisfies FrameworkResizeConfig;
// An environment file switching both drivers.
const productionConfig = {
  storage: { driver: 's3', bucketPublic: 'cdn', bucketPrivate: 'originals' },
  queues: {
    default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize', maxAttempts: 3 },
  },
} satisfies Partial<FrameworkResizeConfig>;
// A resize.ts with only the process-wide sections (no default Resizer).
const processOnlyConfig = {
  queues: { bulk: { driver: 'database' } },
  worker: { ...defaultWorkerOptions, enabled: true },
} satisfies Partial<FrameworkResizeConfig>;
// An environment file that only switches the worker on: the other keys take their defaults.
const workerOnlyConfig = {
  worker: { enabled: true },
} satisfies Partial<FrameworkResizeConfig>;
const bulkQueue: QueueConfig = { driver: 'database', leaseMs: 120_000 };
// The scaffolded construction site (never called here: it would register a Resizer).
const construct = () => new FrameworkResizer({ pipelines: { default: {} } });
void [
  hostConfig,
  listingsConfig,
  productionConfig,
  processOnlyConfig,
  workerOnlyConfig,
  bulkQueue,
  construct,
];
import {
  MongoLockStore,
  MongoMediaStore,
  MongoTaskQueue,
  mongoParts,
  resizeMediaPaths,
  resizeMediaSchemaFragment,
} from '@adaptivestone/framework-module-resize/drivers/mongo.js';
import mongoose from 'mongoose';

// A host media model's schema spreads the fragment next to its own fields; the declarations keep
// the literal leaf types a typed schema needs.
const mediaSchema: {
  name: { type: StringConstructor };
  original: { storageRef: { type: 'Mixed' }; width: { type: NumberConstructor } };
  previews: readonly { identity: { type: StringConstructor } }[];
} = { name: { type: String }, ...resizeMediaSchemaFragment };
const mediaPaths: readonly ['original', 'previews', 'resizeGenerations'] = resizeMediaPaths;
// A typed Mongoose model of such a schema is a media model, castObject included (never called
// here: compiling it is the check).
const typedMediaStore = () => {
  const File = mongoose.model(
    'File',
    new mongoose.Schema({ name: { type: String }, ...resizeMediaSchemaFragment }, { minimize: false }),
  );
  return [new MongoMediaStore({ model: File }), mongoParts(mongoose.connection, { mediaModel: File })];
};
// A strict host passes a loaded Mongoose document, hydrated or lean, as it is (README,
// "Without the framework").
const resolveDocument = async (resizer: Resizer) => {
  const File = mongoose.model(
    'File',
    new mongoose.Schema({ ...resizeMediaSchemaFragment }, { minimize: false }),
  );
  const doc = await File.findById('x').orFail();
  const lean = await File.findById('x').lean().orFail();
  const input: MediaInput = lean;
  for (const media of [doc, lean, input]) {
    await resizer.readAndQueue(media, ['card']);
    await resizer.deleteMedia({ media });
  }
  return resizer.read(doc, ['card']);
};

class MemoryMedia extends MediaStore {
  async loadMedia(): Promise<null> { return null; }
  async commit() { return {status: 'gone' as const, stored: [], removed: []}; }
  async invalidatePreviews() { return {status:'gone' as const, generations:{}, removed:[]}; }
}
class MemoryLocks extends LockStore {
  async acquire() { return true; }
  async extend() { return true; }
  async release() { return true; }
}
const media: MediaStore = new MemoryMedia();
const locks: LockStore = new MemoryLocks();
// A plain object of the contract's shape type-checks as the contract.
const plainMedia: MediaStore = {
  loadMedia: async () => null,
  commit: async () => ({ status: 'gone', stored: [], removed: [] }),
    invalidatePreviews: async () => ({ status: 'gone', generations:{}, removed: [] }),
};
const useProfiles = async (storage: ResizeStorage, file: MediaInput) => {
  const images = await createResizer({}, {
    storage,
    media: {
      loadMedia: async () => null,
      commit: async () => ({ status: 'gone', stored: [], removed: [] }),
      invalidatePreviews: async () => ({ status: 'gone', generations: {}, removed: [] }),
    },
    profiles: { thumb: { geometry: { mode: 'inside', width: 320 }, formats: ['webp'] } },
  });
  const name: 'thumb' = images.read(file, ['thumb'])[0].profile;
  const framework = new FrameworkResizer({ profiles: { card: { geometry: { mode:'inside', width: 360 }, formats:['webp'] } } });
  const direct = new Resizer({ storage, media:plainMedia, profiles:{ card: { geometry: { mode:'inside', width:360 }, formats:['webp'] } } });
  const workerInstances: Resizer[] = [images, direct, framework];
  void workerInstances;
  // @ts-expect-error framework profile names are checked
  framework.read(file, ['crad']);
  // @ts-expect-error direct construction checks profile names too
  direct.read(file, ['crad']);
  await images.ensure('id', [name], { mode: 'inline' });
  // @ts-expect-error a misspelt profile is a type error
  images.read(file, ['thmub']);
  // @ts-expect-error raw sizes are no longer part of the public API
  images.generate({ media: file, sizes: [{ width: 120 }] });
};
void useProfiles;
// createResizer: one config object, each section through a built-in or registered driver.
const factoryConfig = {
  storage: { driver: 'local', rootDir: './var/media', publicBaseUrl: '/media' },
  queues: { default: { driver: 'database' } },
} satisfies ResizerConfig;
const factoryOptions: CreateResizerOptions = { name: 'factory', media: plainMedia };
const viaFactory = (): Promise<Resizer> => createResizer(factoryConfig, factoryOptions);
// Host drivers registered by name: their sections type-check through the registry generics.
interface MemoryStorageSection { driver: 'memory'; prefix: string }
const memoryStorageDriver: StorageDriver<MemoryStorageSection> = {
  fromConfig: (section) => ({
    download: async () => Buffer.alloc(0),
    upload: async () => ({ key: section.prefix }),
    publicUrl: () => section.prefix,
  }),
};
interface RedisQueueSection { driver: 'redis'; url: string }
const redisQueueDriver: QueueDriver<RedisQueueSection> = {
  fromConfig: () => {
    throw new Error('never built here');
  },
};
const hostDrivers = {
  storage: { memory: memoryStorageDriver },
  queue: { redis: redisQueueDriver },
} satisfies DriverRegistry;
const viaHostDrivers = (): Promise<Resizer> =>
  createResizer(
    {
      storage: { driver: 'memory', prefix: '/m' },
      queues: {
        default: { driver: 'database' },
        bulk: { driver: 'redis', url: 'redis://r' },
        // A custom queue's entry takes the timing keys the core reads from every entry.
        timed: { driver: 'redis', url: 'redis://r', maxAttempts: 3 },
      },
    },
    { drivers: hostDrivers, media: plainMedia },
  );
const missingPrefix = (): Promise<Resizer> =>
  // @ts-expect-error a registered storage section keeps its own required keys
  createResizer({ storage: { driver: 'memory' } }, { drivers: hostDrivers, media: plainMedia });
const unregistered = (): Promise<Resizer> =>
  // @ts-expect-error a section whose driver is not registered is refused
  createResizer({ storage: { driver: 'gcs' } }, { media: plainMedia });
// A core construction site (never called here: it would register a Resizer).
const core = () =>
  new Resizer({
    storage: { download: async () => Buffer.alloc(0), upload: async () => ({}), publicUrl: () => '' },
    media: plainMedia,
    locks,
  });
// Removing a media's previews of one pipeline resolves with the storage refs for the host to delete.
const invalidateOpts: InvalidateOpts = { mediaId:'m1', pipeline: 'watermark' };
const invalidated = (): Promise<StorageRef[]> => core().invalidate(invalidateOpts);
// NoopMetrics takes the ResizeMetrics arguments, and still takes none.
new NoopMetrics().count();
new NoopMetrics().timing();
new NoopMetrics().count('resize.read', 1, { outcome: 'ready' });
void [
  media,
  core,
  viaFactory,
  viaHostDrivers,
  missingPrefix,
  unregistered,
  invalidated,
  FrameworkMediaStore,
  FrameworkLockStore,
  MongoMediaStore,
  MongoLockStore,
  MongoTaskQueue,
  mongoParts,
  mediaSchema,
  mediaPaths,
  typedMediaStore,
  resolveDocument,
];

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type ResizerHasPrepareQueue = 'prepareQueue' extends keyof Resizer ? true : false;
type QueueHasPrepare = 'prepare' extends keyof TaskQueue ? true : false;
type LockHasPrepare = 'prepare' extends keyof LockStore ? true : false;
type MediaHasPrepare = 'prepare' extends keyof MediaStore ? true : false;

const resizerHasPrepareQueue: Equal<ResizerHasPrepareQueue, false> = true;
const queueHasPrepare: Equal<QueueHasPrepare, false> = true;
const lockHasPrepare: Equal<LockHasPrepare, false> = true;
const mediaHasPrepare: Equal<MediaHasPrepare, false> = true;

void [
  resizerHasPrepareQueue,
  queueHasPrepare,
  lockHasPrepare,
  mediaHasPrepare,
];
`;

/** Run a command inheriting stdio; throws (failing the smoke) on a non-zero exit. */
function run(cmd: string, args: string[], cwd: string): void {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

/** Run a command and capture stdout (trimmed). */
function capture(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
}

console.log('→ Building dist');
run('node', ['--run', 'build'], ROOT);

const scratch = mkdtempSync(join(tmpdir(), 'resize-smoke-'));
try {
  console.log('→ Packing the published tarball');
  const packOut = capture(
    'npm',
    ['pack', '--silent', '--pack-destination', scratch],
    ROOT,
  );
  const tarball = packOut
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!tarball) {
    throw new Error('npm pack did not report a tarball name');
  }
  const tarballPath = join(scratch, tarball);
  console.log(`  source: ${manifest.name}@${manifest.version} from ${ROOT}`);
  console.log(`  artifact: ${tarball}`);

  // A throwaway consumer. Install the tarball + the REQUIRED peers the import graph needs
  // at module-load time: `@adaptivestone/framework` (the ambient appInstance gateway + the
  // BaseModel the ResizeTask model extends) and `mongoose`. The AWS SDKs are OPTIONAL peers
  // and stay UNINSTALLED here on purpose — step (b) asserts the loud failure.
  const consumer = join(scratch, 'consumer');
  mkdirSync(consumer);
  console.log(
    '→ Installing the tarball + required peers into a throwaway consumer',
  );
  run('npm', ['init', '-y'], consumer);
  run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      tarballPath,
      '@adaptivestone/framework',
      'mongoose',
    ],
    consumer,
  );

  // (a0) AGENTS.md must ship inside the installed package (package.json "files").
  const installedPackage = join(
    consumer,
    'node_modules',
    '@adaptivestone',
    'framework-module-resize',
  );
  const installedAgents = join(installedPackage, 'AGENTS.md');
  if (!existsSync(installedAgents)) {
    throw new Error('installed package is missing AGENTS.md');
  }
  console.log('  ok  AGENTS.md ships with the package');
  if (!existsSync(join(installedPackage, 'UPGRADING.md'))) {
    throw new Error('installed package is missing UPGRADING.md');
  }
  console.log('  ok  UPGRADING.md ships with the package');
  // UPGRADING.md links to the changelog relatively, so it must be in the installed package too.
  if (!existsSync(join(installedPackage, 'CHANGELOG.md'))) {
    throw new Error('installed package is missing CHANGELOG.md');
  }
  console.log('  ok  CHANGELOG.md ships with the package');

  // Compile a real TypeScript consumer against the installed package. Use this repository's
  // pinned compiler directly; do not install or resolve another TypeScript in the consumer.
  const typescriptCompiler = join(
    ROOT,
    'node_modules',
    'typescript',
    'bin',
    'tsc',
  );
  if (!existsSync(typescriptCompiler)) {
    throw new Error(
      `repository TypeScript compiler is missing: ${typescriptCompiler}`,
    );
  }
  const consumerCompilerOptions = {
    lib: ['ESNext'],
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    noEmit: true,
    skipLibCheck: false,
    strict: true,
    target: 'ES2022',
    typeRoots: [join(ROOT, 'node_modules', '@types')],
    types: ['node'],
  };
  writeFileSync(join(consumer, 'checkTypes.mts'), CHECK_TYPES);
  writeFileSync(
    join(consumer, 'tsconfig.smoke.json'),
    JSON.stringify(
      {
        compilerOptions: consumerCompilerOptions,
        files: ['./checkTypes.mts'],
      },
      null,
      2,
    ),
  );
  console.log(
    '→ Type-checking a consumer against the installed package declarations',
  );
  run(
    process.execPath,
    [typescriptCompiler, '--project', 'tsconfig.smoke.json'],
    consumer,
  );
  console.log(
    '  ok  installed declarations type-check without runtime preparation APIs',
  );

  // (a) main entry imports + exposes the core exports, (b) optional subpaths fail loudly
  // without their SDKs, (c) the always-safe subpaths import. Runs INSIDE the consumer so
  // module resolution is the consumer's, exercising the real published resolution.
  writeFileSync(join(consumer, 'checkCore.mjs'), CHECK_CORE);
  console.log(
    '→ Verifying the installed package (core surface, AWS SDKs absent)',
  );
  run('node', ['checkCore.mjs'], consumer);

  // (d) the resize-scaffold bin: emit the 4 integration files into a scratch dir, then
  // `--check` must pass (exit 0). Run from a subdir inside the consumer so npx resolves the
  // bin from the consumer's node_modules/.bin.
  const scaffoldDir = join(consumer, 'scaffold-scratch');
  mkdirSync(scaffoldDir);
  console.log('→ Running the resize-scaffold bin');
  run('npx', ['--no', '--', 'resize-scaffold'], scaffoldDir);
  const scaffoldFiles = [
    'src/resizer.ts',
    'src/models/ResizeTask.ts',
    'src/commands/ResizeWorker.ts',
    'src/config/resize.ts',
  ];
  for (const rel of scaffoldFiles) {
    if (!existsSync(join(scaffoldDir, rel))) {
      throw new Error(`resize-scaffold did not emit ${rel}`);
    }
  }
  console.log(`  ok  scaffold emitted ${scaffoldFiles.length} files`);
  const agentsPointer = join(scaffoldDir, 'AGENTS.md');
  if (!existsSync(agentsPointer)) {
    throw new Error('resize-scaffold did not write the AGENTS.md pointer');
  }
  if (
    !readFileSync(agentsPointer, 'utf8').includes(
      'framework-module-resize:agents:start',
    )
  ) {
    throw new Error('AGENTS.md pointer is missing its idempotency marker');
  }
  console.log('  ok  scaffold wrote the AGENTS.md pointer');
  const gitignore = join(scaffoldDir, '.gitignore');
  if (
    !existsSync(gitignore) ||
    !readFileSync(gitignore, 'utf8').includes('/var/')
  ) {
    throw new Error('resize-scaffold did not add /var/ to .gitignore');
  }
  console.log('  ok  scaffold added /var/ to .gitignore');
  run('npx', ['--no', '--', 'resize-scaffold', '--check'], scaffoldDir);
  console.log('  ok  resize-scaffold --check exited 0');

  // (d2) the emitted files compile against the installed package and peers, as in a framework
  // host. The consumer's own `npm init -y` package is CommonJS, so each scaffold directory gets
  // an ESM package.json; the worker command imports `../resizer.ts`, hence
  // allowImportingTsExtensions.
  const writeEsmPackage = (dir: string): void => {
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify({ type: 'module' }, null, 2)}\n`,
    );
  };
  const compileScaffold = (dir: string): void => {
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            ...consumerCompilerOptions,
            allowImportingTsExtensions: true,
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
    );
    run(
      process.execPath,
      [typescriptCompiler, '--project', 'tsconfig.json'],
      dir,
    );
  };
  writeEsmPackage(scaffoldDir);
  compileScaffold(scaffoldDir);
  console.log(
    '  ok  the default scaffold compiles against the installed package',
  );

  // (d3) `--inline`: only the construction site and the config, then its own --check.
  const inlineDir = join(consumer, 'scaffold-inline');
  mkdirSync(inlineDir);
  writeEsmPackage(inlineDir);
  run(
    'npx',
    ['--no', '--', 'resize-scaffold', '--inline', '--agents', 'skip'],
    inlineDir,
  );
  const inlineSrc = join(inlineDir, 'src');
  const inlineFiles = readdirSync(inlineSrc, { recursive: true })
    .map(String)
    .filter((rel) => statSync(join(inlineSrc, rel)).isFile())
    .map((rel) => rel.split(sep).join('/'))
    .sort();
  const expectedInlineFiles = ['config/resize.ts', 'resizer.ts'];
  if (JSON.stringify(inlineFiles) !== JSON.stringify(expectedInlineFiles)) {
    throw new Error(
      `resize-scaffold --inline emitted ${JSON.stringify(inlineFiles)}, expected ${JSON.stringify(expectedInlineFiles)}`,
    );
  }
  run(
    'npx',
    ['--no', '--', 'resize-scaffold', '--check', '--inline'],
    inlineDir,
  );
  compileScaffold(inlineDir);
  console.log(
    '  ok  an --inline scaffold passes --check --inline and compiles',
  );

  // (d4) `--eject`: the full editable ResizeTask model, then --check.
  const ejectDir = join(consumer, 'scaffold-eject');
  mkdirSync(ejectDir);
  writeEsmPackage(ejectDir);
  run(
    'npx',
    ['--no', '--', 'resize-scaffold', '--eject', '--agents', 'skip'],
    ejectDir,
  );
  // The same four files as the default form, with the full model in place of the shim.
  for (const rel of scaffoldFiles) {
    if (!existsSync(join(ejectDir, rel))) {
      throw new Error(`resize-scaffold --eject did not emit ${rel}`);
    }
  }
  if (
    !readFileSync(join(ejectDir, 'src/models/ResizeTask.ts'), 'utf8').includes(
      'extends BaseModel',
    )
  ) {
    throw new Error(
      'resize-scaffold --eject did not emit the full model: src/models/ResizeTask.ts does not contain `extends BaseModel`',
    );
  }
  run('npx', ['--no', '--', 'resize-scaffold', '--check'], ejectDir);
  compileScaffold(ejectDir);
  console.log('  ok  an --eject scaffold passes --check and compiles');

  // (e) install the AWS SDKs a host needs, then the sqs/s3 subpaths must import and expose their
  // classes. The presigner stays out on purpose: only signedUrl may ask for it.
  console.log('→ Installing the AWS SDKs, re-checking the optional subpaths');
  run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '@aws-sdk/client-s3',
      '@aws-sdk/client-sqs',
    ],
    consumer,
  );
  writeFileSync(join(consumer, 'checkAws.mjs'), CHECK_AWS);
  run('node', ['checkAws.mjs'], consumer);

  // (f) a second consumer WITHOUT peer dependencies: the main entry must not need the framework.
  const bare = join(scratch, 'framework-free');
  mkdirSync(bare);
  console.log(
    '→ Installing the tarball without peers, checking the framework-free core',
  );
  run('npm', ['init', '-y'], bare);
  run(
    'npm',
    ['install', '--no-audit', '--no-fund', '--omit=peer', tarballPath],
    bare,
  );
  writeFileSync(join(bare, 'checkFrameworkFree.mjs'), CHECK_FRAMEWORK_FREE);
  run('node', ['checkFrameworkFree.mjs'], bare);

  console.log('\n✓ Packaging smoke test passed');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
