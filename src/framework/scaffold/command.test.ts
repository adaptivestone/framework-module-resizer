import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  test('emits practical card, model, worker and config files', async () => {
    const { code, out } = await run([]);
    assert.equal(code, 0);
    for (const file of [RESIZER, MODEL, COMMAND, CONFIG]) {
      assert.ok(out.includes(`created          ${file}`), out);
    }

    const resizer = await read(RESIZER);
    assert.match(resizer, /new FrameworkResizer\(\{/);
    assert.match(resizer, /card: \{ mode: 'cover', width: 360, height: 270 \}/);
    assert.doesNotMatch(resizer, /geometry:|formats:|pipelines:/);
    assert.doesNotMatch(resizer, /^\s*(storage|media|locks|tasks):/m);
    assert.match(resizer, /resizer\.verify\(\) after server\.init\(\)/);
    assert.match(resizer, /resizer\.url\(file, 'card'\)/);
    assert.match(resizer, /resizer\.ensure\(String\(file\.id\), 'card'\)/);

    assert.match(
      await read(MODEL),
      /^import ResizeTaskModel from '@adaptivestone\/framework-module-resize\/framework\/ResizeTaskModel\.js';$/m,
    );
    assert.match(await read(MODEL), /extends ResizeTaskModel/);
    const command = await read(COMMAND);
    assert.match(command, /^import '\.\.\/resizer\.ts';$/m);
    assert.match(
      command,
      /export \{ ResizeWorker as default \} from '@adaptivestone\/framework-module-resize\/framework\.js';/,
    );

    const config = await read(CONFIG);
    assert.match(
      config,
      /^import type \{ FrameworkResizeConfig \} from '@adaptivestone\/framework-module-resize\/framework\.js';$/m,
    );
    assert.match(config, /satisfies FrameworkResizeConfig;/);
    assert.doesNotMatch(
      config,
      /defaultFrameworkResizeConfig|defaultWorkerOptions|\.\.\./,
    );
    assert.match(config, /mediaModelName: 'File'/);
    assert.match(config, /driver: 'local'/);
    assert.match(
      config,
      /^ {2}queues: \{ default: \{ driver: 'database' \} \},/m,
    );
    assert.doesNotMatch(
      config,
      /^ {2}queue:/m,
      'the default queue is implicit',
    );
    assert.match(config, /^ {2}worker: \{ enabled: false \},$/m);
    assert.match(config, /Create ResizeTask indexes through a migration/);
  });

  test('the config can be loaded without a runtime import of the package', async () => {
    await run([]);
    await writeFile(join(root, 'package.json'), '{ "type": "module" }\n');
    const { default: config } = await import(
      pathToFileURL(join(root, CONFIG)).href
    );
    assert.deepEqual(config, {
      mediaModelName: 'File',
      storage: {
        driver: 'local',
        rootDir: './var/media',
        privateRootDir: './var/media-private',
        publicBaseUrl:
          process.env.RESIZE_PUBLIC_BASE_URL || 'http://localhost:3300/media',
      },
      queues: { default: { driver: 'database' } },
      worker: { enabled: false },
    });
  });
});

describe('runScaffold — idempotency & --force', () => {
  test('re-run without --force skips existing files (unchanged, exit 0)', async () => {
    await run([]);
    const before = await stat(join(root, MODEL));
    const beforeContent = await read(MODEL);

    const { code, out } = await run([]);
    assert.equal(code, 0);
    // A space sets the longest status off from its path too.
    assert.match(out, /^exists \(skipped\) +src\/resizer\.ts$/m);
    assert.doesNotMatch(out, /^exists \(skipped\)\S/m);

    const after = await stat(join(root, MODEL));
    assert.equal(after.mtimeMs, before.mtimeMs); // not touched
    assert.equal(await read(MODEL), beforeContent);
  });

  test('--force overwrites an existing file', async () => {
    await run([]);
    await writeFile(join(root, MODEL), '// hand-edited\n');
    const pointer = await read('AGENTS.md');
    const rule = await read('.gitignore');

    const { code, out } = await run(['--force']);
    assert.equal(code, 0);
    assert.match(out, /overwrote|overwrit/i);
    assert.match(await read(MODEL), /extends ResizeTaskModel/); // template restored
    // What the host owns too is left as it is: the pointer block and the rule are there already.
    assert.match(out, /exists \(skipped\)\s*AGENTS\.md/);
    assert.match(out, /exists \(skipped\)\s*\.gitignore/);
    assert.equal(await read('AGENTS.md'), pointer);
    assert.equal(await read('.gitignore'), rule);
  });
});

describe('runScaffold — usage errors', () => {
  test('an unknown option or a positional argument is rejected before any writes', async () => {
    for (const [argv, why] of [
      [['--eject'], /Unknown option/],
      [['--inline', '--eager'], /Unknown option/],
      [['--check', '--unknown'], /Unknown option/],
      [['--help', '--eject'], /Unknown option/],
      [['--out', 'new-project', '--eject'], /Unknown option/],
      [['unexpected'], /Unexpected argument/],
    ] as const) {
      const { code, err } = await run([...argv]);
      assert.equal(code, 1, argv.join(' '));
      assert.match(err, why);
      assert.deepEqual(await readdir(root), []);
    }
  });
});

describe('runScaffold — --inline', () => {
  test('emits only resizer.ts and config with background tasks disabled', async () => {
    const { code } = await run(['--inline']);
    assert.equal(code, 0);
    assert.match(await read('.gitignore'), /^\/var\/$/m);
    assert.match(await read('AGENTS.md'), /framework-module-resize:agents/);
    assert.equal(await exists(RESIZER), true);
    assert.equal(await exists(CONFIG), true);
    assert.equal(await exists(MODEL), false);
    assert.equal(await exists(COMMAND), false);

    const resizer = await read(RESIZER);
    assert.match(resizer, /new FrameworkResizer\(\{/);
    assert.match(resizer, /card: \{ mode: 'cover', width: 360, height: 270 \}/);
    const config = await read(CONFIG);
    assert.match(config, /driver: 'local'/);
    assert.match(config, /^ {2}queue: false,/m);
    assert.doesNotMatch(config, /^\s*(queues|worker):/m);
    assert.match(
      config,
      /ensure\(\) renders inline when background tasks are disabled/,
    );
    assert.match(
      config,
      /^import type \{ FrameworkResizeConfig \} from '@adaptivestone\/framework-module-resize\/framework\.js';$/m,
    );
    assert.doesNotMatch(
      config,
      /defaultFrameworkResizeConfig|defaultWorkerOptions/,
    );
  });
});

describe('runScaffold — --check', () => {
  for (const flags of [[], ['--inline']]) {
    test(`a clean ${flags[0] ?? 'queued'} scaffold passes`, async () => {
      await run(flags);
      const { code, out } = await run(['--check', ...flags]);
      assert.equal(code, 0);
      assert.match(out, /ok/);
      assert.doesNotMatch(out, /missing|drift/);
      assert.match(
        out,
        /does not run or validate TypeScript configs or environment overrides/,
      );
    });
  }

  test('each missing file fails', async () => {
    await run([]);
    for (const file of [RESIZER, MODEL, COMMAND, CONFIG]) {
      const text = await read(file);
      await rm(join(root, file));
      const { code, out } = await run(['--check']);
      assert.equal(code, 1);
      assert.ok(out.includes(`missing          ${file}`), out);
      await writeFile(join(root, file), text);
    }
    assert.equal((await run(['--check'])).code, 0);
  });

  test('a resizer without a construction site is drift', async () => {
    await run([]);
    await writeFile(join(root, RESIZER), 'export const resizer = {};\n');
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /drift\s+src\/resizer\.ts/);
  });

  test('a core Resizer construction site is also supported', async () => {
    await run([]);
    await writeFile(
      join(root, RESIZER),
      'export const resizer = new Resizer({});\n',
    );
    assert.equal((await run(['--check'])).code, 0);
  });

  test('a model or a command without the shim references of the package is drift, and is left alone', async () => {
    await run([]);
    for (const [file, text, why] of [
      ...[
        'export default class ResizeTask {}\n',
        "import { ResizeTaskModel } from '@adaptivestone/framework-module-resize/framework.js';\nexport default class ResizeTask extends ResizeTaskModel {}\n",
        "import BaseModel from '@adaptivestone/framework/modules/BaseModel.js';\nexport default class ResizeTask extends BaseModel {}\n",
      ].map(
        (text) =>
          [
            MODEL,
            text,
            /drift\s+src\/models\/ResizeTask\.ts.*framework\/ResizeTaskModel\.js.*delete the file and re-run npx --no -- resize-scaffold for a fresh shim/s,
          ] as const,
      ),
      ...[
        "export { default } from './somewhere-else.js';\n",
        "export { ResizeWorker as default } from '@adaptivestone/framework-module-resize/framework.js';\n",
      ].map(
        (text) =>
          [
            COMMAND,
            text,
            /drift\s+src\/commands\/ResizeWorker\.ts — must import.*re-run npx --no -- resize-scaffold/s,
          ] as const,
      ),
    ]) {
      const shim = await read(file);
      await writeFile(join(root, file), text);
      const { code, out } = await run(['--check']);
      assert.equal(code, 1, text);
      assert.match(out, why);
      assert.doesNotMatch(out, /--force|--eject/);
      assert.equal(await read(file), text);
      await writeFile(join(root, file), shim);
    }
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
    assert.equal((await run(['--check'])).code, 0);
  });

  test('configs are checked for existence only and environment overrides are untouched', async () => {
    await run([]);
    const config =
      "throw new Error('config must not run');\nexport default { invalid TypeScript;\n";
    const override =
      "throw new Error('override must not run');\nexport default { queue: { driver: 'database' } };\n";
    await writeFile(join(root, CONFIG), config);
    await writeFile(join(root, 'src/config/resize.production.ts'), override);
    for (const flags of [['--check'], ['--check', '--inline']]) {
      const { code, out } = await run(flags);
      assert.equal(code, 0, out);
      assert.match(out, /ok\s+src\/config\/resize\.ts/);
      assert.doesNotMatch(out, /resize\.production\.ts/);
      assert.equal(await read(CONFIG), config);
      assert.equal(await read('src/config/resize.production.ts'), override);
    }
  });

  test('a directory in place of a required file fails', async () => {
    await run([]);
    await rm(join(root, CONFIG));
    await mkdir(join(root, CONFIG));
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /missing\s+src\/config\/resize\.ts/);
  });

  test('never creates files in an empty root', async () => {
    const { code, out } = await run(['--check']);
    assert.equal(code, 1);
    assert.match(out, /missing/);
    assert.deepEqual(await readdir(root), []);
  });

  test('neither the pointer nor the ignore rule is checked or written', async () => {
    await run(['--agents', 'skip']);
    await rm(join(root, '.gitignore'));
    assert.equal((await run(['--check'])).code, 0);
    assert.equal(await exists('AGENTS.md'), false);
    assert.equal(await exists('.gitignore'), false);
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
    // One invocation, after the install, in the form that cannot install; npx still looks the
    // name up, so the text says "install" and not "fetch".
    assert.match(
      out,
      /Usage: npx --no -- resize-scaffold \[options\] {3}\(after npm i @adaptivestone\/framework-module-resize\)/,
    );
    assert.match(
      out,
      /--no refuses to install a package of that name from the registry/,
    );
    assert.doesNotMatch(out, /refuses to fetch/);
    assert.match(out, /\.gitignore/);
    assert.match(out, /src\/config\/resize\.ts is checked for existence only/);
    assert.match(
      out,
      /Does not run or validate TypeScript configs or environment overrides/,
    );
    assert.doesNotMatch(out, /--eject|old shape/);
    assert.deepEqual(await readdir(root), []);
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
});

// Build/packaging smoke — cheap source assertions (no real build in the unit suite).
describe('packaging smoke', () => {
  test('package.json names the repository, the model file for codegen and the command, which has a shebang', async () => {
    const pkg = JSON.parse(
      await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
    );
    assert.equal(
      pkg.repository.url,
      'git+https://github.com/adaptivestone/framework-module-resizer.git',
    );
    assert.equal(
      pkg.exports['./framework/ResizeTaskModel.js'],
      './dist/framework/ResizeTaskModel.js',
    );
    assert.equal(
      pkg.bin['resize-scaffold'],
      'dist/framework/scaffold/command.js',
    );
    const src = await readFile(
      new URL('./command.ts', import.meta.url),
      'utf8',
    );
    assert.equal(src.split('\n')[0], '#!/usr/bin/env node');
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
      assert.match(source, /Never serve a folder above rootDir/);
      assert.doesNotMatch(source, /s3-request-presigner/);
      // Read as one text across its wrapped lines.
      const text = source.replace(/\n\s*\/\/\s*/g, ' ');
      assert.match(
        text,
        /Set RESIZE_PUBLIC_BASE_URL in every deployed environment/,
      );
      assert.match(
        text,
        /An override that moves rootDir must move privateRootDir too/,
      );
      assert.match(text, /Change this to your media model's registered name/);
    });
  }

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

  test('a line git reads as the rule leaves the file alone; after any other the rule is added', async () => {
    for (const [i, [line, ignored]] of GIT_READS.entries()) {
      const dir = join(root, String(i));
      const file = join(dir, '.gitignore');
      const before = `node_modules\n${line}\ndist\n`;
      await mkdir(dir);
      await writeFile(file, before);
      const { out } = await run([], dir);
      const label = JSON.stringify(line);
      assert.equal(
        await readFile(file, 'utf8'),
        ignored ? before : `${before}\n${IGNORE_BLOCK}`,
        label,
      );
      assert.match(
        out,
        ignored ? /exists \(skipped\)\s*\.gitignore/ : /appended\s+\.gitignore/,
        label,
      );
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

  test('a ! line for var that can win gets a warning, and the file is left alone', async () => {
    for (const [file] of NEGATIONS) {
      await writeFile(join(root, '.gitignore'), file);
      const { code, out } = await run(['--force']);
      assert.equal(code, 0);
      assert.equal(await read('.gitignore'), file);
      assert.match(
        out,
        /warning\s+\.gitignore — a ! line can bring var\/ back into version control, private originals included: check with git check-ignore var\/media-private\/x/,
      );
      assert.doesNotMatch(out, /exists \(skipped\)\s*\.gitignore/);
    }
  });

  let hasGit = true;
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    hasGit = false;
  }

  // The real git, without the machine's own excludes. It runs in CI; a machine without it skips.
  test('the two tables above are what git does, and after a run the private originals are ignored', {
    skip: hasGit ? false : 'git is not installed',
  }, async () => {
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (args: string[], input?: string) =>
      execFileSync('git', ['-C', root, ...args], { env, input }).toString();
    git(['init', '-q']);
    // One folder per file: git reads a .gitignore in a folder from that folder.
    const files = [
      ...GIT_READS.map(
        ([line, ignored]) =>
          [`node_modules\n${line}\ndist\n`, ignored] as const,
      ),
      ...NEGATIONS,
    ];
    for (const [i, [text]] of files.entries()) {
      await mkdir(join(root, String(i)));
      await writeFile(join(root, String(i), '.gitignore'), text);
    }
    const original = (i: number) => `${i}/var/media-private/a.jpg`;
    const ignored = () => {
      const paths = files.map((_file, i) => original(i)).join('\n');
      const found = new Set(
        git(['check-ignore', '--stdin'], paths).split('\n'),
      );
      return files.map(([text], i) => [text, found.has(original(i))]);
    };
    assert.deepEqual(ignored(), files);
    for (const i of GIT_READS.keys()) {
      await run([], join(root, String(i)));
    }
    assert.deepEqual(
      ignored(),
      files.map(([text, was], i) => [text, was || i < GIT_READS.length]),
    );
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

  test('next steps name verify, the card, the queue, the worker switch, the serving rule and the indexes', async () => {
    const { out } = await run([]);
    assert.match(out, /resizer\.verify\(\) after server\.init\(\)/);
    assert.match(out, /resizer\.url\(file, 'card'\)/);
    assert.match(out, /resizer\.ensure\(String\(file\.id\), 'card'\)/);
    assert.match(
      out,
      /`queues` in src\/config\/resize\.ts defines the 'default' queue/,
    );
    assert.doesNotMatch(out, /was kept/);
    assert.match(out, /'sqs'/);
    assert.match(
      out,
      /worker: \{ enabled: true \} in src\/config\/resize\.ts or an environment file/,
    );
    assert.match(out, /for the worker to run/);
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
      /resizer\.ensure\(String\(file\.id\), 'card'\) generates inline after saving the original/,
    );
    assert.doesNotMatch(out, /npm run cli ResizeWorker/);
  });

  test('next steps tell the host to add the queue when the run kept a config without queues', async () => {
    await run(['--inline']);
    const inlineConfig = await read(CONFIG);
    const { out } = await run([]);
    assert.equal(await read(CONFIG), inlineConfig, 'the host config stays');
    assert.doesNotMatch(out, /defines the 'default' queue/);
    assert.match(
      out,
      /src\/config\/resize\.ts was kept: if it has no `queues`, add queues: \{ default: \{ driver: 'database' \} \}.*Remove queue: false to use the 'default' queue/s,
    );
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
