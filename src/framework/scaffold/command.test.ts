import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resetAppInstance,
  setAppInstance,
} from '@adaptivestone/framework/helpers/appInstance.js';
import defaultResizeConfig from '../../config/resize.ts';
import { getProcessConfig, getResizeConfig } from '../config.ts';
import {
  defaultFrameworkResizeConfig,
  defaultWorkerOptions,
} from '../defaults.ts';
import { runScaffold } from './command.ts';

// A fresh temp project root per test (node:fs.mkdtemp under os.tmpdir()).
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'resize-scaffold-'));
});
afterEach(async () => {
  resetAppInstance();
  await rm(root, { recursive: true, force: true });
});

// runScaffold prints per-file status via console.log and a failure via console.error; capture both
// so tests can assert on the lines while keeping the fixed runScaffold(argv, cwd) signature.
async function run(
  argv: string[],
  cwd = root,
): Promise<{ code: number; out: string; err: string }> {
  const lines: string[] = [];
  const errors: string[] = [];
  const orig = { log: console.log, error: console.error };
  console.log = (...a: unknown[]) => {
    lines.push(a.map(String).join(' '));
  };
  console.error = (...a: unknown[]) => {
    errors.push(a.map(String).join(' '));
  };
  try {
    const code = await runScaffold(argv, cwd);
    return { code, out: lines.join('\n'), err: errors.join('\n') };
  } finally {
    Object.assign(console, orig);
  }
}

const read = (rel: string) => readFile(join(root, rel), 'utf8');
const exists = (rel: string) =>
  stat(join(root, rel)).then(
    () => true,
    () => false,
  );

const MODEL = 'src/models/ResizeTask.ts';
const COMMAND = 'src/commands/ResizeWorker.ts';
const RESIZER = 'src/resizer.ts';
const CONFIG = 'src/config/resize.ts';

describe('runScaffold — default run', () => {
  test('emits the four files with the expected key content', async () => {
    const { code } = await run([]);
    assert.equal(code, 0);

    const resizer = await read(RESIZER);
    assert.match(resizer, /new FrameworkResizer\(\{/);
    assert.match(resizer, /framework\.js/);
    assert.doesNotMatch(
      resizer,
      /^\s*(storage|media|locks|tasks):/m,
      'drivers live in the config',
    );
    assert.match(
      resizer,
      /a normal static import is fine[\s\S]+resizer\.verify\(\)/,
      'the framework is read lazily, so the guidance is a static import (+ verify() at boot)',
    );
    assert.match(await read(MODEL), /extends ResizeTaskModel/);
    const command = await read(COMMAND);
    assert.match(
      command,
      /^import '\.\.\/resizer\.ts';$/m,
      'the worker command must build the Resizers in the CLI process',
    );
    assert.match(
      command,
      /export \{ ResizeWorker as default \} from '@adaptivestone\/framework-module-resize\/framework\.js';/,
    );
    const configSource = await read(CONFIG);
    for (const name of [
      'defaultFrameworkResizeConfig',
      'defaultWorkerOptions',
    ]) {
      assert.match(
        configSource,
        new RegExp(
          `^import \\{[^}]*\\b${name}\\b[^}]*\\} from '@adaptivestone/framework-module-resize/framework\\.js';$`,
          'm',
        ),
        `${name} is imported from …/framework.js`,
      );
    }
    assert.equal(
      configSource.match(/from '@adaptivestone\/framework-module-resize\//g)
        ?.length,
      1,
      'one import, from …/framework.js',
    );
    assert.doesNotMatch(configSource, /config\/resize\.js/);
    assert.match(
      configSource,
      /^ {2}worker: \{ \.\.\.defaultWorkerOptions, enabled: false \},$/m,
    );
    assert.match(configSource, /enabled: true[^\n]*`npm run cli ResizeWorker`/);
    assert.match(configSource, /storage: \{ driver: 'local'/);
    assert.match(configSource, /^ {2}queue: 'default',/m);
    assert.match(
      configSource,
      /^ {2}queues: \{ default: \{ driver: 'database' \} \},/m,
    );
    assert.match(
      configSource,
      /indexes[\s\S]+migration process; the module never creates them/,
    );
    // The per-Resizer sections first, then the process-wide ones, in this order.
    let at = -1;
    for (const part of [
      '...defaultFrameworkResizeConfig,',
      "mediaModelName: 'File'",
      "storage: { driver: 'local'",
      "queue: 'default',",
      '// process-wide sections, read only from this file',
      "queues: { default: { driver: 'database' } },",
      "// or { driver: 'sqs', queueUrl: '…' }",
      '// coordination: { gateTtlMs: 600_000, cooldownMs: 600_000 }',
      'worker: { ...defaultWorkerOptions, enabled: false },',
      '} satisfies FrameworkResizeConfig;',
    ]) {
      const next = configSource.indexOf(part, at + 1);
      assert.ok(next > at, `${part} comes next`);
      at = next;
    }
    // The closing comment after it, read as one text across its wrapped lines.
    assert.ok(
      configSource
        .slice(at)
        .replace(/\n\s*\/\/\s*/g, ' ')
        .includes(
          'a resize.ts that holds only the process-wide sections (no default Resizer) writes `satisfies Partial<FrameworkResizeConfig>`',
        ),
      'the closing comment says what a process-only resize.ts writes',
    );

    // The template's effective config, mirrored here so it is checked by the resolvers.
    const scaffoldedConfig = {
      ...defaultFrameworkResizeConfig,
      mediaModelName: 'File',
      storage: {
        driver: 'local' as const,
        rootDir: './var/media',
        publicBaseUrl: '/media',
      },
      queue: 'default',
      queues: { default: { driver: 'database' as const } },
      worker: { ...defaultWorkerOptions, enabled: false },
    };
    assert.deepEqual(scaffoldedConfig.upload.formats, [
      'jpeg',
      'png',
      'webp',
      'avif',
      'gif',
      'svg',
    ]);
    assert.deepEqual(Object.keys(scaffoldedConfig.encode.formats), [
      'jpeg',
      'webp',
      'avif',
    ]);
    assert.deepEqual(scaffoldedConfig.encode.formats.tiff, undefined);

    setAppInstance({
      getConfig: () => scaffoldedConfig,
      getModel: () => ({}),
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    const resolved = getResizeConfig();
    assert.equal(resolved.mediaModelName, 'File');
    assert.equal(resolved.queue, 'default');
    assert.strictEqual(resolved.storage, scaffoldedConfig.storage);
    assert.strictEqual(resolved.image.encode, scaffoldedConfig.encode);
    const processConfig = getProcessConfig();
    assert.deepEqual([...processConfig.queues.keys()], ['default']);
    assert.equal(
      processConfig.queues.get('default')?.section.driver,
      'database',
    );
    assert.deepEqual(processConfig.worker, scaffoldedConfig.worker);
    assert.equal(processConfig.coordination, undefined);
  });

  test('auto-creates missing directories', async () => {
    // The temp root starts empty — no src/, no nested dirs.
    assert.equal(await exists('src'), false);
    await run([]);
    assert.equal(await exists('src/models'), true);
    assert.equal(await exists('src/commands'), true);
    assert.equal(await exists('src/config'), true);
  });

  test('reports each written file as created', async () => {
    const { out } = await run([]);
    assert.match(out, /created/);
    assert.match(out, new RegExp(RESIZER));
    assert.match(out, new RegExp(MODEL));
  });

  test('the model shim imports the defining file so codegen can follow its ancestor', async () => {
    await run([]);
    assert.match(
      await read(MODEL),
      /^import ResizeTaskModel from '@adaptivestone\/framework-module-resize\/framework\/ResizeTaskModel\.js';$/m,
    );
  });

  test('next steps explain the queues and the worker switch required to run the worker', async () => {
    const { out } = await run([]);
    assert.match(out, /`queues`/);
    assert.match(out, /'sqs'/);
    assert.match(out, /worker\.enabled/);
    assert.match(
      out,
      /worker: \{ enabled: true \} in src\/config\/resize\.ts or an environment file/,
    );
    assert.match(out, /for the worker to run/);
  });

  test('the usage text names queues and worker.enabled', async () => {
    const { out } = await run(['--help']);
    assert.match(out, /`queues`/);
    assert.match(out, /worker\.enabled/);
  });

  test('the config template shows a second backend, the repeatable --queue and PartialFrameworkResizeConfig', async () => {
    await run([]);
    const config = await read(CONFIG);
    assert.match(config, /bulk: \{ driver: 'sqs', queueUrl: '…' \}/);
    assert.match(
      config,
      /npm run cli ResizeWorker -- --queue=default --queue=bulk/,
    );
    assert.match(config, /satisfies PartialFrameworkResizeConfig/);
  });
});

describe('runScaffold — idempotency & --force', () => {
  test('re-run without --force skips existing files (unchanged, exit 0)', async () => {
    await run([]);
    const before = await stat(join(root, MODEL));
    const beforeContent = await read(MODEL);

    const { code, out } = await run([]);
    assert.equal(code, 0);
    assert.match(out, /exists \(skipped\)/);

    const after = await stat(join(root, MODEL));
    assert.equal(after.mtimeMs, before.mtimeMs); // not touched
    assert.equal(await read(MODEL), beforeContent);
  });

  test('a space sets each status off from its path, after the longest status too', async () => {
    await run([]);
    const { out } = await run([]);
    assert.match(out, /^exists \(skipped\) +src\/resizer\.ts$/m);
    for (const line of out.split('\n')) {
      assert.doesNotMatch(line, /^exists \(skipped\)\S/, line);
    }
  });

  test('--force overwrites an existing file', async () => {
    await run([]);
    await writeFile(join(root, MODEL), '// hand-edited\n');
    assert.match(await read(MODEL), /hand-edited/);

    const { code, out } = await run(['--force']);
    assert.equal(code, 0);
    assert.match(out, /overwrote|overwrit/i);
    assert.match(await read(MODEL), /extends ResizeTaskModel/); // template restored
  });
});

describe('runScaffold — --eject', () => {
  test('writes the full editable model (schema + indexes, BaseModel subpath)', async () => {
    const { code } = await run(['--eject']);
    assert.equal(code, 0);

    const model = await read(MODEL);
    assert.match(model, /modelSchema/);
    assert.match(model, /initHooks/);
    assert.match(model, /extends BaseModel/);
    assert.match(model, /@adaptivestone\/framework\/modules\/BaseModel\.js/);
    assert.match(
      model,
      /resizer:\s*\{\s*type:\s*String,\s*default:\s*'default'\s*\}/,
      'the ejected schema records the Resizer of each task',
    );
    assert.match(
      model,
      /queue:\s*\{\s*type:\s*String,\s*default:\s*'default'\s*\}/,
      'the ejected schema records the queue of each task',
    );
    assert.match(
      model,
      /availableAt:\s*\{\s*type:\s*Date,\s*default:\s*Date\.now\s*\}/,
      'the ejected schema records when each task is due',
    );
    assert.match(
      model,
      /\{ queue: 1, status: 1, availableAt: 1 \}/,
      'the ejected schema carries the queue-scoped claim index',
    );
    assert.doesNotMatch(model, /\{ queue: 1, status: 1, createdAt: 1 \}/);
    // Still the full set of files.
    assert.equal(await exists(COMMAND), true);
    assert.equal(await exists(CONFIG), true);
  });

  test('the ejected schema carries active, cooldownUntil and the gate index, and no requestKey', async () => {
    await run(['--eject']);
    const model = await read(MODEL);
    assert.match(
      model,
      /active:\s*\{\s*type:\s*Boolean/,
      'the ejected schema marks the task that holds the gate',
    );
    assert.match(
      model,
      /cooldownUntil:\s*\{\s*type:\s*Date/,
      'the ejected schema records how long a dead task keeps the gate',
    );
    assert.match(
      model,
      /\{ resizer: 1, fileId: 1, pipeline: 1, queue: 1 \}/,
      'the ejected schema carries the gate index',
    );
    assert.match(
      model,
      /partialFilterExpression:\s*\{\s*active:\s*true\s*\}/,
      'the gate index covers active tasks only',
    );
    assert.doesNotMatch(model, /requestKey/);
  });

  test('an ejected model that still declares requestKey is not drift', async () => {
    await run(['--eject']);
    const model = (await read(MODEL)).replace(
      /^ {6}queue: \{[^\n]+\n/m,
      (line) => `${line}      requestKey: { type: String },\n`,
    );
    assert.match(model, /requestKey: \{ type: String \}/);
    await writeFile(join(root, MODEL), model);
    const { code, out } = await run(['--check']);
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /drift/);
  });

  test('honors skip-if-exists without --force', async () => {
    await run([]); // writes the shim
    const { out } = await run(['--eject']); // model already exists
    assert.match(out, /exists \(skipped\)/);
    assert.match(await read(MODEL), /extends ResizeTaskModel/); // still the shim
  });
});

describe('runScaffold — --inline', () => {
  test('rejects the removed flag and the incompatible model option', async () => {
    const removed = await run(['--eager']);
    assert.equal(removed.code, 1);
    assert.match(removed.err, /--eager was renamed to --inline/);
    const incompatible = await run(['--inline', '--eject']);
    assert.equal(incompatible.code, 1);
    assert.match(
      incompatible.err,
      /--inline and --eject cannot be used together/,
    );
    assert.equal(await exists('src'), false);
  });

  test('emits only resizer.ts + config, with local storage and no task queue', async () => {
    const { code } = await run(['--inline']);
    assert.equal(code, 0);

    assert.equal(await exists(RESIZER), true);
    assert.equal(await exists(CONFIG), true);
    assert.equal(await exists(MODEL), false);
    assert.equal(await exists(COMMAND), false);

    const resizer = await read(RESIZER);
    assert.match(resizer, /a normal static import is fine/);
    assert.match(resizer, /new FrameworkResizer\(\{/);
    const configSource = await read(CONFIG);
    assert.match(configSource, /storage: \{ driver: 'local'[^}]*publicBaseUrl/);
    assert.match(configSource, /^ {2}queue: false,/m);
    assert.doesNotMatch(configSource, /^\s*queues:/m, 'inline: no task queues');
    assert.match(
      configSource,
      /Generate previews with ensure\(\.\.\., \{ mode: 'inline' \}\)/,
    );
    assert.match(
      configSource,
      /^import \{\n {2}defaultFrameworkResizeConfig,\n {2}type FrameworkResizeConfig,\n\} from '@adaptivestone\/framework-module-resize\/framework\.js';$/m,
    );
    assert.doesNotMatch(configSource, /config\/resize\.js/);
    assert.doesNotMatch(
      configSource,
      /^\s*(\/\/\s*)?worker:/m,
      'inline: no worker section',
    );
  });
});

describe('runScaffold — --check', () => {
  test('clean scaffold → exit 0 with ok lines', async () => {
    await run([]);
    const { code, out } = await run(['--check']);
    assert.equal(code, 0);
    assert.match(out, /ok/);
    assert.doesNotMatch(out, /missing|drift/);
  });

  test('missing file → exit 1 + missing', async () => {
    await run([]);
    await rm(join(root, CONFIG));
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /missing/);
  });

  test('corrupted model shim (no extends ResizeTaskModel) → exit 1 + drift', async () => {
    await run([]);
    await writeFile(join(root, MODEL), 'export default class ResizeTask {}\n');
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /drift/);
    assert.match(
      out,
      /delete the file and re-run npx --no -- resize-scaffold for a fresh shim/,
    );
    assert.doesNotMatch(out, /--force/);
  });

  test('an ejected model passes --check (it owns its schema)', async () => {
    await run(['--eject']);
    const { code, out } = await run(['--check']);
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /drift/);
  });

  test('a shim importing the defining model subpath passes --check', async () => {
    await run([]);
    await writeFile(
      join(root, MODEL),
      "import ResizeTaskModel from '@adaptivestone/framework-module-resize/framework/ResizeTaskModel.js';\nexport default class ResizeTask extends ResizeTaskModel {}\n",
    );
    const { code, out } = await run(['--check']);
    assert.equal(code, 0, out);
  });

  test('the old barrel import is drift with a regeneration hint that keeps the host files', async () => {
    await run([]);
    const oldShim =
      "import { ResizeTaskModel } from '@adaptivestone/framework-module-resize/framework.js';\nexport default class ResizeTask extends ResizeTaskModel {}\n";
    await writeFile(join(root, MODEL), oldShim);
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /drift\s+src\/models\/ResizeTask\.ts/);
    assert.match(out, /framework\/ResizeTaskModel\.js/);
    assert.match(
      out,
      /delete the file and re-run npx --no -- resize-scaffold for a fresh shim/,
    );
    assert.doesNotMatch(out, /--force/);
    assert.equal(
      await read(MODEL),
      oldShim,
      '--check never rewrites the host model',
    );
  });

  for (const fields of [
    ['resizer'],
    ['queue'],
    ['availableAt'],
    ['active'],
    ['cooldownUntil'],
    ['demandVersion'],
    ['startedAt'],
    ['finishedAt'],
    ['startedAt', 'finishedAt'],
    ['resizer', 'queue', 'availableAt', 'active', 'cooldownUntil'],
  ]) {
    test(`an ejected model missing ${fields.join(', ')} is drift even with its indexes intact`, async () => {
      await run(['--eject']);
      const ejected = await read(MODEL);
      let model = ejected;
      for (const field of fields) {
        const without = model.replace(
          new RegExp(`^ {6}${field}: \\{[^\\n]+\\n`, 'm'),
          '',
        );
        assert.notEqual(without, model, `the template declares ${field}`);
        model = without;
      }
      await writeFile(join(root, MODEL), model);
      const { code, out } = await run(['--check']);
      assert.equal(code, 1);
      assert.match(out, /drift\s+src\/models\/ResizeTask\.ts/);
      assert.match(
        out,
        /an ejected BaseModel with resizer, queue, availableAt, active, cooldownUntil, startedAt and finishedAt fields/,
      );
      assert.match(
        out,
        /port the resizer, queue, availableAt, active, cooldownUntil, startedAt and finishedAt fields \(and the gate index\)/,
      );
      assert.match(
        out,
        /delete the file and re-run npx --no -- resize-scaffold --eject/,
      );
      assert.doesNotMatch(out, /--force/);
      assert.equal(
        await read(MODEL),
        model,
        '--check never rewrites an ejected model',
      );
    });
  }

  for (const field of [
    'profile',
    'sizeKey',
    'format',
    'recipe',
    'sourceRevision',
    'generation',
  ]) {
    test(`an ejected model missing previews.${field} is drift`, async () => {
      await run(['--eject']);
      const ejected = await read(MODEL);
      const outdated = ejected.replace(
        new RegExp(`^ {10}${field}: \\{[^\\n]+\\n`, 'm'),
        '',
      );
      assert.notEqual(
        outdated,
        ejected,
        `the template declares previews.${field}`,
      );
      await writeFile(join(root, MODEL), outdated);
      const { code, out } = await run(['--check']);
      assert.equal(code, 1);
      assert.match(out, /drift\s+src\/models\/ResizeTask\.ts/);
      assert.match(
        out,
        /demandVersion and previews\.profile, sizeKey, format, recipe, sourceRevision and generation/,
      );
      assert.equal(
        await read(MODEL),
        outdated,
        '--check never rewrites an ejected model',
      );
    });
  }

  test('a profile field outside previews does not satisfy the ejected preview schema check', async () => {
    await run(['--eject']);
    const ejected = await read(MODEL);
    const misplaced = ejected
      .replace(/^ {10}profile: \{[^\n]+\n/m, '')
      .replace(
        '      status: {',
        '      profile: { type: String },\n      status: {',
      );
    await writeFile(join(root, MODEL), misplaced);
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /drift\s+src\/models\/ResizeTask\.ts/);
  });

  test('the --eject template declares startedAt and finishedAt and passes --check', async () => {
    await run(['--eject']);
    const ejected = await read(MODEL);
    assert.match(ejected, /startedAt:\s*\{\s*type:\s*Date\s*\}/);
    assert.match(ejected, /finishedAt:\s*\{\s*type:\s*Date\s*\}/);
    const clean = await run(['--check']);
    assert.equal(clean.code, 0, clean.out);
    assert.doesNotMatch(clean.out, /drift/);
  });

  test('an old model shim importing the removed subpath → exit 1 + drift', async () => {
    await run([]);
    await writeFile(
      join(root, MODEL),
      "import ResizeTaskModel from '@adaptivestone/framework-module-resize/models/ResizeTask.js';\nexport default class ResizeTask extends ResizeTaskModel {}\n",
    );
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(
      out,
      /drift\s+src\/models\/ResizeTask\.ts — must extend ResizeTaskModel/,
    );
  });

  test('drifted command re-export path → exit 1 + drift', async () => {
    await run([]);
    await writeFile(
      join(root, COMMAND),
      "export { default } from './somewhere-else.js';\n",
    );
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /drift/);
  });

  test('bare command re-export (no construction site) → exit 1 + drift with the fix', async () => {
    await run([]);
    await writeFile(
      join(root, COMMAND),
      "export { ResizeWorker as default } from '@adaptivestone/framework-module-resize/framework.js';\n",
    );
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /drift\s+src\/commands\/ResizeWorker\.ts — must import/);
    assert.match(out, /re-run npx --no -- resize-scaffold/);
  });

  test('a host command that builds its Resizers from ../resizer.ts passes', async () => {
    await run([]);
    await writeFile(
      join(root, COMMAND),
      [
        "import { ResizeWorker as ModuleResizeWorker } from '@adaptivestone/framework-module-resize/framework.js';",
        "import { ensureResizers } from '../resizer.ts';",
        'export default class ResizeWorker extends ModuleResizeWorker {',
        '  async run() { ensureResizers(); return super.run(); }',
        '}',
        '',
      ].join('\n'),
    );
    const { code } = await run(['--check']);
    assert.equal(code, 0);
  });

  test('--check reports an old-shape config as drift with the migration hint', async () => {
    await run([]);
    // What resize-scaffold wrote before 0.3.0.
    const oldConfig = [
      "import type { FrameworkResizeConfig } from '@adaptivestone/framework-module-resize/framework.js';",
      "import { defaultFrameworkResizeConfig } from '@adaptivestone/framework-module-resize/config/resize.js';",
      '',
      'export default {',
      '  ...defaultFrameworkResizeConfig,',
      "  mediaModelName: 'File',",
      "  queue: { driver: 'database' },",
      '} satisfies FrameworkResizeConfig;',
      '',
    ].join('\n');
    const newImport = oldConfig.replace(
      'framework-module-resize/config/resize.js',
      'framework-module-resize/framework.js',
    );
    for (const [label, content] of [
      ['the old import and a queue object', oldConfig],
      ['a queue object', newImport],
      ['a queue object, spaced', newImport.replace('queue: {', 'queue :{')],
      [
        'the old import, wrapped',
        oldConfig
          .replace("queue: { driver: 'database' }", "queue: 'default'")
          .replace(
            'import { defaultFrameworkResizeConfig } from',
            'import {\n  defaultFrameworkResizeConfig,\n} from',
          ),
      ],
    ]) {
      await writeFile(join(root, CONFIG), content);
      for (const flags of [['--check'], ['--check', '--inline']]) {
        const { code, out } = await run(flags);
        assert.equal(code, 1, `${label} ${flags.join(' ')}`);
        assert.match(
          out,
          /drift\s+src\/config\/resize\.ts — uses the old config shape/,
          label,
        );
        assert.ok(
          out.includes(
            "define each queue once as queues: { default: { driver: 'database' } }, set queue: 'default' (a name), and import defaultFrameworkResizeConfig and defaultWorkerOptions from @adaptivestone/framework-module-resize/framework.js (CHANGELOG 0.3.0); or move the file aside, re-run npx --no -- resize-scaffold and copy your settings back",
          ),
          label,
        );
      }
      assert.equal(
        await read(CONFIG),
        content,
        '--check never rewrites the config',
      );
    }
  });

  test('a fresh scaffold passes --check; a commented-out old line is no drift', async () => {
    for (const flags of [[], ['--inline']]) {
      await rm(join(root, 'src'), { recursive: true, force: true });
      await run([...flags, '--agents', 'skip']);
      const fresh = await run(['--check', ...flags]);
      assert.equal(fresh.code, 0, fresh.out);
      assert.match(fresh.out, /ok\s+src\/config\/resize\.ts/);
      const config = (await read(CONFIG)).replace(
        'export default {',
        [
          "// import { defaultFrameworkResizeConfig } from '@adaptivestone/framework-module-resize/config/resize.js';",
          'export default {',
          "  // queue: { driver: 'database' },",
          "    //queue:{ driver: 'sqs', queueUrl: '…' },",
        ].join('\n'),
      );
      await writeFile(join(root, CONFIG), config);
      const commented = await run(['--check', ...flags]);
      assert.equal(commented.code, 0, commented.out);
      assert.doesNotMatch(commented.out, /drift/);
    }
  });

  test('a queue entry nested in queues is no drift; only a top-level queue object is', async () => {
    await run([]);
    const config = (queues: string) =>
      [
        "import { defaultFrameworkResizeConfig, type FrameworkResizeConfig } from '@adaptivestone/framework-module-resize/framework.js';",
        '',
        'export default {',
        '  ...defaultFrameworkResizeConfig,',
        "  mediaModelName: 'File', // the host's media model { (a brace in a comment)",
        "  storage: { driver: 'local', rootDir: './var/{media}', publicBaseUrl: '/media' },",
        "  queue: 'queue',",
        queues,
        '} satisfies FrameworkResizeConfig;',
        '',
      ].join('\n');
    for (const queues of [
      "  queues: { queue: { driver: 'database' } },",
      [
        '  queues: {',
        "    default: { driver: 'database' },",
        "    queue: { driver: 'sqs', queueUrl: 'https://sqs.example/{q}' },",
        '  },',
      ].join('\n'),
    ]) {
      await writeFile(join(root, CONFIG), config(queues));
      const { code, out } = await run(['--check']);
      assert.equal(code, 0, out);
      assert.match(out, /ok\s+src\/config\/resize\.ts/);
    }
    await writeFile(
      join(root, CONFIG),
      config("  queues: { queue: { driver: 'database' } },").replace(
        "  queue: 'queue',",
        "  queue: { driver: 'database' },",
      ),
    );
    const { code, out } = await run(['--check']);
    assert.equal(code, 1, out);
    assert.match(
      out,
      /drift\s+src\/config\/resize\.ts — uses the old config shape/,
    );
  });

  test('an old-shape environment override is drift naming that file; a new-shape one passes', async () => {
    await run([]);
    const production = 'src/config/resize.production.ts';
    await writeFile(
      join(root, production),
      [
        "import type { FrameworkResizeConfig } from '@adaptivestone/framework-module-resize/framework.js';",
        '',
        'export default {',
        "  queue: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' },",
        '} satisfies Partial<FrameworkResizeConfig>;',
        '',
      ].join('\n'),
    );
    for (const flags of [['--check'], ['--check', '--inline']]) {
      const { code, out } = await run(flags);
      assert.equal(code, 1, out);
      assert.match(out, /ok\s+src\/config\/resize\.ts/);
      assert.match(
        out,
        /drift\s+src\/config\/resize\.production\.ts — uses the old config shape — define the queue in queues of src\/config\/resize\.ts \(or in this override\)/,
      );
      // The scaffold never writes an override, so its hint never says to re-run it.
      const line = out
        .split('\n')
        .find((l) => l.includes('resize.production.ts'));
      assert.ok(line !== undefined, out);
      assert.ok(
        line?.includes('then delete the old queue: { … } object'),
        line,
      );
      assert.doesNotMatch(line ?? '', /resize-scaffold/);
    }
    await writeFile(
      join(root, production),
      [
        "import type { FrameworkResizeConfig } from '@adaptivestone/framework-module-resize/framework.js';",
        '',
        'export default {',
        "  queues: { default: { driver: 'sqs', queueUrl: 'https://sqs.example/resize' } },",
        '} satisfies Partial<FrameworkResizeConfig>;',
        '',
      ].join('\n'),
    );
    const { code, out } = await run(['--check']);
    assert.equal(code, 0, out);
    assert.match(out, /ok\s+src\/config\/resize\.production\.ts/);
  });

  test('no line of the config templates matches the old-shape check, comments included', async () => {
    for (const name of ['resize.config.ts.tpl', 'resize.config.queue.ts.tpl']) {
      const source = await readFile(
        new URL(`./templates/${name}`, import.meta.url),
        'utf8',
      );
      for (const line of source.split('\n')) {
        assert.doesNotMatch(line, /\bqueue\s*:\s*\{/, `${name}: ${line}`);
        assert.doesNotMatch(line, /config\/resize\.js/, `${name}: ${line}`);
      }
    }
  });

  test('never creates files (empty root → exit 1, nothing written)', async () => {
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /missing/);
    assert.equal(await exists('src'), false);
    assert.equal(await exists(RESIZER), false);
  });
});

describe('runScaffold — --out', () => {
  test('redirects the project root', async () => {
    const outDir = join(root, 'nested', 'app');
    await mkdir(outDir, { recursive: true });
    const { code } = await run(['--out', outDir], root);
    assert.equal(code, 0);
    assert.equal(await exists('nested/app/src/resizer.ts'), true);
    assert.equal(await exists(RESIZER), false); // NOT at the cwd root
  });
});

describe('runScaffold — --help', () => {
  test('prints usage and exits 0 without writing', async () => {
    const { code, out } = await run(['--help']);
    assert.equal(code, 0);
    assert.match(out, /resize-scaffold/);
    assert.equal(await exists(RESIZER), false);
  });

  test('it says --no refuses to install, since npx still looks the name up', async () => {
    const { out } = await run(['--help']);
    assert.match(
      out,
      /--no refuses to install a package of that name from the registry/,
    );
    assert.doesNotMatch(out, /refuses to fetch/);
  });
});

describe('runScaffold — --agents pointer', () => {
  const START = '<!-- framework-module-resize:agents:start -->';
  const POINTER_PATH =
    'node_modules/@adaptivestone/framework-module-resize/AGENTS.md';

  test('default run creates AGENTS.md with the marked pointer', async () => {
    const { code, out } = await run([]);
    assert.equal(code, 0);
    assert.match(out, /AGENTS\.md/);
    const doc = await read('AGENTS.md');
    assert.ok(doc.includes(START));
    assert.ok(doc.includes(POINTER_PATH));
    assert.ok(doc.includes('framework-module-resize:agents:end'));
  });

  test('re-run is idempotent: marker detected, file byte-identical, reported skipped', async () => {
    await run([]);
    const before = await read('AGENTS.md');
    const { code, out } = await run([]);
    assert.equal(code, 0);
    assert.match(out, /exists \(skipped\)\s*AGENTS\.md/);
    assert.equal(await read('AGENTS.md'), before);
  });

  test('existing host AGENTS.md is appended to, never rewritten', async () => {
    await writeFile(
      join(root, 'AGENTS.md'),
      '# Host rules\n\nDo not break prod.\n',
    );
    const { code, out } = await run([]);
    assert.equal(code, 0);
    assert.match(out, /appended\s*AGENTS\.md/);
    const doc = await read('AGENTS.md');
    assert.ok(doc.startsWith('# Host rules')); // host content stays first and intact
    assert.match(doc, /Do not break prod\./);
    assert.ok(doc.includes(START));
  });

  test('--agents claude targets CLAUDE.md instead', async () => {
    const { code } = await run(['--agents', 'claude']);
    assert.equal(code, 0);
    assert.equal(await exists('AGENTS.md'), false);
    assert.ok((await read('CLAUDE.md')).includes(START));
  });

  test('--agents print writes no file and prints the snippet', async () => {
    const { code, out } = await run(['--agents', 'print']);
    assert.equal(code, 0);
    assert.equal(await exists('AGENTS.md'), false);
    assert.ok(out.includes(START));
    assert.ok(out.includes(POINTER_PATH));
  });

  test('--agents skip writes no file and prints no snippet', async () => {
    const { code, out } = await run(['--agents', 'skip']);
    assert.equal(code, 0);
    assert.equal(await exists('AGENTS.md'), false);
    assert.ok(!out.includes(START));
  });

  test('invalid --agents value → usage + exit 1, nothing written', async () => {
    const { code, out } = await run(['--agents', 'bogus']);
    assert.equal(code, 1);
    assert.match(out, /resize-scaffold/); // usage text
    assert.equal(await exists('src'), false);
    assert.equal(await exists('AGENTS.md'), false);
  });

  test('--force does not rewrite an existing pointer block', async () => {
    await run([]);
    const before = await read('AGENTS.md');
    const { out } = await run(['--force']);
    assert.match(out, /exists \(skipped\)\s*AGENTS\.md/);
    assert.equal(await read('AGENTS.md'), before);
  });

  test('--inline runs also get the pointer', async () => {
    const { code } = await run(['--inline']);
    assert.equal(code, 0);
    assert.ok((await read('AGENTS.md')).includes(START));
  });

  test('--check ignores the pointer entirely (no write, no failure without it)', async () => {
    await run(['--agents', 'skip']); // scaffold WITHOUT a pointer
    const { code } = await run(['--check']);
    assert.equal(code, 0); // absence of the pointer must never fail a host CI
    assert.equal(await exists('AGENTS.md'), false); // and --check never writes one
  });
});

// Build/packaging smoke — cheap source assertions (no real build in the unit suite).
describe('packaging smoke', () => {
  test('repository metadata points at framework-module-resizer', async () => {
    const pkg = JSON.parse(
      await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
    );
    assert.equal(
      pkg.repository.url,
      'git+https://github.com/adaptivestone/framework-module-resizer.git',
    );
  });

  test('package exports the defining model file for scaffold codegen', async () => {
    const pkg = JSON.parse(
      await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
    );
    assert.equal(
      pkg.exports['./framework/ResizeTaskModel.js'],
      './dist/framework/ResizeTaskModel.js',
    );
  });

  test('command.ts starts with the node shebang', async () => {
    const src = await readFile(
      fileURLToPath(new URL('./command.ts', import.meta.url)),
      'utf8',
    );
    assert.equal(src.split('\n')[0], '#!/usr/bin/env node');
  });

  test('package.json bin points at dist/framework/scaffold/command.js', async () => {
    const pkg = JSON.parse(
      await readFile(
        fileURLToPath(new URL('../../../package.json', import.meta.url)),
        'utf8',
      ),
    );
    assert.equal(
      pkg.bin['resize-scaffold'],
      'dist/framework/scaffold/command.js',
    );
  });
});

describe('runScaffold — local storage', () => {
  const IGNORE_BLOCK =
    '# Local resize storage: private originals and previews\n/var/\n';

  for (const flags of [[], ['--inline']]) {
    test(`the ${flags[0] ?? 'default'} config writes the private root and an absolute URL from the environment`, async () => {
      await run(flags);
      const source = await read(CONFIG);
      assert.match(source, /privateRootDir: '\.\/var\/media-private'/);
      assert.match(
        source,
        /publicBaseUrl: process\.env\['RESIZE_PUBLIC_BASE_URL'\] \|\| 'http:\/\/localhost:3300\/media'/,
      );
      assert.doesNotMatch(source, /publicBaseUrl: '\/media'/);
      assert.doesNotMatch(source, /TODO\(REQUIRED\)/);
      assert.match(source, /Never serve a folder above/);
      assert.doesNotMatch(source, /s3-request-presigner/);
      // Read as one text across its wrapped lines.
      const text = source.replace(/\n\s*\/\/\s*/g, ' ');
      assert.match(
        text,
        /set RESIZE_PUBLIC_BASE_URL in every deployed environment/,
      );
      assert.match(
        text,
        /An override that moves `rootDir` must move `privateRootDir` too/,
      );
      assert.match(
        text,
        /With a wrong name, verify\(\) throws RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN/,
      );
    });
  }

  test('--check passes on a config scaffolded with the dot form, since it is never diffed', async () => {
    await run([]);
    await writeFile(
      join(root, CONFIG),
      (await read(CONFIG)).replace(
        "process.env['RESIZE_PUBLIC_BASE_URL']",
        'process.env.RESIZE_PUBLIC_BASE_URL',
      ),
    );
    const { code, out } = await run(['--check']);
    assert.equal(code, 0, out);
  });

  test('the run that writes the config creates .gitignore with /var/', async () => {
    const { out } = await run([]);
    assert.equal(await read('.gitignore'), IGNORE_BLOCK);
    assert.match(out, /created\s+\.gitignore/);
  });

  test('an existing .gitignore gets the rule appended after a blank line', async () => {
    await writeFile(join(root, '.gitignore'), 'node_modules\n');
    const { out } = await run([]);
    assert.equal(await read('.gitignore'), `node_modules\n\n${IGNORE_BLOCK}`);
    assert.match(out, /appended\s+\.gitignore/);
  });

  test('an empty .gitignore gets the rule with no blank lines before it', async () => {
    await writeFile(join(root, '.gitignore'), '');
    const { out } = await run([]);
    assert.equal(await read('.gitignore'), IGNORE_BLOCK);
    assert.match(out, /appended\s+\.gitignore/);
  });

  // [line, what git does with it]. Measured with `git check-ignore`, and measured again below where
  // the suite can run git. git strips only trailing spaces: a leading space or a tab is pattern.
  const GIT_READS: Array<[string, boolean]> = [
    ['var', true],
    ['var/', true],
    ['/var', true],
    ['/var/', true],
    ['var/*', true],
    ['/var/**', true],
    ['/var/ ', true],
    ['/var/   ', true],
    ['var  ', true],
    ['  /var/  ', false],
    [' /var/', false],
    ['\t/var/', false],
    ['var/\t', false],
    ['/var/\t ', false],
    ['src/var', false],
    ['# /var/', false],
    ['!/var/', false],
    ['/var/media', false],
    ['/variables/', false],
  ];

  for (const [line, ignored] of GIT_READS) {
    test(`the line ${JSON.stringify(line)} ${ignored ? 'is a rule: the file is left alone' : 'is no rule: the rule is added'}`, async () => {
      const before = `node_modules\n${line}\ndist\n`;
      await writeFile(join(root, '.gitignore'), before);
      const { out } = await run([]);
      if (ignored) {
        assert.equal(await read('.gitignore'), before);
        assert.match(out, /exists \(skipped\)\s*\.gitignore/);
      } else {
        assert.equal(await read('.gitignore'), `${before}\n${IGNORE_BLOCK}`);
        assert.match(out, /appended\s+\.gitignore/);
      }
    });
  }

  // The real git, without the machine's own excludes. It runs in CI; a machine without it skips.
  const gitIgnores = (ignoreFile: string, dir: string): boolean => {
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
    execFileSync('git', ['init', '-q', dir], { env });
    writeFileSync(join(dir, '.gitignore'), ignoreFile);
    try {
      execFileSync(
        'git',
        ['-C', dir, 'check-ignore', '-q', 'var/media-private/a.jpg'],
        { env },
      );
      return true;
    } catch (err) {
      // 1 is git's "not ignored"; anything else is git failing.
      if ((err as { status?: number }).status === 1) {
        return false;
      }
      throw err;
    }
  };
  let hasGit = true;
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    hasGit = false;
  }
  const skipWithoutGit = hasGit ? false : 'git is not installed';

  test('the table above is what git does, and after a run the private originals are ignored', {
    skip: skipWithoutGit,
  }, async () => {
    for (const [line, ignored] of GIT_READS) {
      const dir = await mkdtemp(join(tmpdir(), 'resize-gitignore-'));
      try {
        const before = `node_modules\n${line}\ndist\n`;
        assert.equal(gitIgnores(before, dir), ignored, JSON.stringify(line));
        await run([], dir);
        assert.equal(
          gitIgnores(await readFile(join(dir, '.gitignore'), 'utf8'), dir),
          true,
          `after a run, with ${JSON.stringify(line)}`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  // [the file, whether git still ignores the private originals]
  const NEGATIONS: Array<[string, boolean]> = [
    ['var/\n!var/\n', false],
    ['/var/\n!/var/\n', false],
    ['var/*\n!var/media-private/\n', false],
    ['/var/\n!/var/media-private/\n', true],
    ['!var/\nvar/\n', true],
    ['var\n!var  \n', false],
    ['var/\n!**/var/\n', false],
  ];

  for (const [file] of NEGATIONS) {
    test(`a ! line for var in ${JSON.stringify(file)} gets a warning, and the file is left alone`, async () => {
      await writeFile(join(root, '.gitignore'), file);
      const { code, out } = await run([]);
      assert.equal(code, 0);
      assert.equal(await read('.gitignore'), file);
      assert.match(
        out,
        /warning\s+\.gitignore — a ! line can bring var\/ back into version control, private originals included: check with git check-ignore var\/media-private\/x/,
      );
      assert.doesNotMatch(out, /exists \(skipped\)\s*\.gitignore/);
    });
  }

  test('the negation table is what git does', {
    skip: skipWithoutGit,
  }, async () => {
    for (const [file, ignored] of NEGATIONS) {
      const dir = await mkdtemp(join(tmpdir(), 'resize-gitignore-'));
      try {
        assert.equal(gitIgnores(file, dir), ignored, JSON.stringify(file));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test('a ! line for another folder gets no warning', async () => {
    await writeFile(
      join(root, '.gitignore'),
      '/var/\n!/variables/\n!src/var/\n',
    );
    const { out } = await run([]);
    assert.doesNotMatch(out, /warning/);
    assert.match(out, /exists \(skipped\)\s*\.gitignore/);
  });

  test('a .gitignore with CRLF line endings is read correctly', async () => {
    const before = 'node_modules\r\n/var/\r\n';
    await writeFile(join(root, '.gitignore'), before);
    const { out } = await run([]);
    assert.equal(await read('.gitignore'), before);
    assert.match(out, /exists \(skipped\)\s*\.gitignore/);
  });

  test('a ! line with no rule beside it does not count: the rule goes after it, and wins', async () => {
    await writeFile(join(root, '.gitignore'), '!/var/\n');
    const { out } = await run([]);
    assert.equal(await read('.gitignore'), `!/var/\n\n${IGNORE_BLOCK}`);
    assert.doesNotMatch(out, /warning/);
  });

  test('a re-run that keeps the config does not touch .gitignore', async () => {
    await run([]);
    await rm(join(root, '.gitignore'));
    const { out } = await run([]);
    assert.equal(await exists('.gitignore'), false);
    assert.doesNotMatch(out, /\.gitignore/);
  });

  test("a run over a host's own config leaves it and .gitignore alone", async () => {
    const hostConfig = 'export default { mine: true };\n';
    await mkdir(join(root, 'src/config'), { recursive: true });
    await writeFile(join(root, CONFIG), hostConfig);
    await writeFile(join(root, '.gitignore'), 'node_modules\n');
    await run(['--inline']);
    assert.equal(await read(CONFIG), hostConfig);
    assert.equal(await read('.gitignore'), 'node_modules\n');
  });

  test('--force writes the config, so it adds the rule', async () => {
    await run([]);
    await writeFile(join(root, '.gitignore'), 'node_modules\n');
    const { out } = await run(['--force']);
    assert.equal(await read('.gitignore'), `node_modules\n\n${IGNORE_BLOCK}`);
    assert.match(out, /appended\s+\.gitignore/);
  });

  test('--force keeps a rule that is already there', async () => {
    await run([]);
    const { out } = await run(['--force']);
    assert.equal(await read('.gitignore'), IGNORE_BLOCK);
    assert.match(out, /exists \(skipped\)\s*\.gitignore/);
  });

  test('--check writes no .gitignore', async () => {
    await run(['--check']);
    assert.equal(await exists('.gitignore'), false);
    await run([]);
    await rm(join(root, '.gitignore'));
    const { code } = await run(['--check']);
    assert.equal(code, 0);
    assert.equal(await exists('.gitignore'), false);
  });

  test('--inline adds the rule too', async () => {
    await run(['--inline']);
    assert.equal(await read('.gitignore'), IGNORE_BLOCK);
  });

  test('--out puts the rule in that project root', async () => {
    await run(['--out', 'app']);
    assert.equal(await read('app/.gitignore'), IGNORE_BLOCK);
    assert.equal(await exists('.gitignore'), false);
  });

  test('a directory named .gitignore stops the run before the config, and the re-run retries', async () => {
    await mkdir(join(root, '.gitignore'));
    const { code, err } = await run([]);
    assert.equal(code, 1);
    assert.match(err, /could not write \.gitignore/);
    assert.equal(await exists(CONFIG), false);
    assert.equal(await exists(RESIZER), false);

    await rm(join(root, '.gitignore'), { recursive: true });
    const again = await run([]);
    assert.equal(again.code, 0);
    assert.equal(await read('.gitignore'), IGNORE_BLOCK);
    assert.equal(await exists(CONFIG), true);
  });

  // chmod does not stop root.
  const skipAsRoot = process.getuid?.() === 0 ? 'running as root' : false;

  test('a read-only .gitignore stops the run before the config, and the re-run retries', {
    skip: skipAsRoot,
  }, async () => {
    await writeFile(join(root, '.gitignore'), 'node_modules\n');
    await chmod(join(root, '.gitignore'), 0o444);
    const { code, err } = await run([]);
    assert.equal(code, 1);
    assert.match(err, /could not write \.gitignore/);
    assert.equal(await exists(CONFIG), false);

    await chmod(join(root, '.gitignore'), 0o644);
    assert.equal((await run([])).code, 0);
    assert.equal(await read('.gitignore'), `node_modules\n\n${IGNORE_BLOCK}`);
    assert.equal(await exists(CONFIG), true);
  });

  test('a read-only AGENTS.md fails the run and names it, with the rule already in place', {
    skip: skipAsRoot,
  }, async () => {
    await writeFile(join(root, 'AGENTS.md'), 'mine\n');
    await chmod(join(root, 'AGENTS.md'), 0o444);
    const { code, err } = await run([]);
    assert.equal(code, 1);
    assert.match(err, /could not write the agents pointer: .*AGENTS\.md/);
    assert.equal(await read('.gitignore'), IGNORE_BLOCK);
    assert.equal(await read('AGENTS.md'), 'mine\n');

    // The config is there by now, so the re-run finishes the pointer and keeps the rule.
    await chmod(join(root, 'AGENTS.md'), 0o644);
    assert.equal((await run([])).code, 0);
    assert.match(
      await read('AGENTS.md'),
      /^mine\n\n<!-- framework-module-resize/,
    );
    assert.equal(await read('.gitignore'), IGNORE_BLOCK);
  });

  test('next steps name the local serving rule and the right indexes', async () => {
    const { out } = await run([]);
    assert.match(out, /Serve local files/);
    assert.match(out, /never var\/ itself/);
    assert.match(
      out,
      /Set RESIZE_PUBLIC_BASE_URL in every deployed environment/,
    );
    assert.doesNotMatch(out, /ResizeTask and Lock/);
    assert.match(out, /'File' is a guess/);
  });

  test('inline next steps end with inline ensure after saving', async () => {
    const { out } = await run(['--inline']);
    assert.match(
      out,
      /resizer\.ensure\(.*mode: 'inline'.*after saving the original/,
    );
    assert.doesNotMatch(out, /npm run cli ResizeWorker/);
  });

  test('next steps say the queue is defined when the run wrote the config', async () => {
    const { out } = await run([]);
    assert.match(
      out,
      /`queues` in src\/config\/resize\.ts defines the 'default' queue/,
    );
    assert.doesNotMatch(out, /was kept/);
  });

  test('next steps tell the host to add the queue when the run kept a config without queues', async () => {
    await run(['--inline']);
    const inlineConfig = await read(CONFIG);
    const { out } = await run([]);
    assert.equal(await read(CONFIG), inlineConfig, 'the host config stays');
    assert.doesNotMatch(out, /defines the 'default' queue/);
    assert.match(
      out,
      /src\/config\/resize\.ts was kept: if it has no `queues`, add queues: \{ default: \{ driver: 'database' \} \}.*Set queue: 'default' in place of queue: false/s,
    );
  });

  test('the usage names one invocation, after the install, in the form that cannot install', async () => {
    const { out } = await run(['--help']);
    assert.match(
      out,
      /Usage: npx --no -- resize-scaffold \[options\] {3}\(after npm i @adaptivestone\/framework-module-resize\)/,
    );
    assert.match(out, /\.gitignore/);
  });

  test('no command a host copies can fetch a package named resize-scaffold', async () => {
    // Plain `npx resize-scaffold` installs that name from the registry when the package is missing,
    // and `npx --no resize-scaffold --inline` hands --inline to npm, which refuses it on npm 12.
    const repo = fileURLToPath(new URL('../../../', import.meta.url));
    const templates = fileURLToPath(new URL('./templates/', import.meta.url));
    const sources = [
      join(repo, 'README.md'),
      join(repo, 'AGENTS.md'),
      join(repo, 'UPGRADING.md'),
      join(repo, 'RELEASE.md'),
      join(repo, 'CHANGELOG.md'),
      fileURLToPath(new URL('./command.ts', import.meta.url)),
      ...(await readdir(templates)).map((name) => join(templates, name)),
    ];
    for (const file of sources) {
      const text = (await readFile(file, 'utf8')).replace(/\s+/g, ' ');
      assert.doesNotMatch(text, /npx resize-scaffold/, file);
      assert.doesNotMatch(text, /npx --no resize-scaffold/, file);
      assert.doesNotMatch(text, /npx --no-install resize-scaffold/, file);
    }
  });
});

describe('scaffolded ResizeWorker command', () => {
  test('loads src/resizer.ts before the module worker starts', async () => {
    await run([]);
    // The temp root cannot resolve the package name; point the shim at this checkout's command.
    const moduleCommand = pathToFileURL(
      fileURLToPath(new URL('../index.ts', import.meta.url)),
    ).href;
    const shim = (await read(COMMAND)).replace(
      '@adaptivestone/framework-module-resize/framework.js',
      moduleCommand,
    );
    await writeFile(join(root, COMMAND), shim);
    await writeFile(join(root, 'package.json'), '{ "type": "module" }\n');
    // Stand-in construction site: records that it ran.
    await writeFile(
      join(root, RESIZER),
      'Object.assign(globalThis, { resizeSiteLoaded: true });\nexport {};\n',
    );
    const flags = globalThis as { resizeSiteLoaded?: boolean };
    let loadedWhenWorkerStarted: boolean | undefined;
    setAppInstance({
      // runResizeWorker reads the config first; worker.enabled is false, so it returns there.
      getConfig: () => {
        loadedWhenWorkerStarted = flags.resizeSiteLoaded;
        return { ...defaultResizeConfig, mediaModelName: 'File' };
      },
      getModel: () => undefined,
      logger: { info() {}, warn() {}, error() {} },
    } as never);
    try {
      const { default: Command } = await import(
        pathToFileURL(join(root, COMMAND)).href
      );
      assert.equal(await new Command({}, {}, {}).run(), false);
      assert.equal(loadedWhenWorkerStarted, true);
    } finally {
      delete flags.resizeSiteLoaded;
    }
  });
});
