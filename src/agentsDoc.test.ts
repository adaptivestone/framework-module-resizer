import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
// The real export surface — if AGENTS.md names something this entry doesn't export, fail.
import * as mainEntry from './index.ts';
import { RESIZE_ERROR_CODES } from './testHelpers/errorCodes.ts';

const AGENTS_URL = new URL('../AGENTS.md', import.meta.url);
const PKG_URL = new URL('../package.json', import.meta.url);

const readAgents = () => readFile(AGENTS_URL, 'utf8');
const readPkg = async () => JSON.parse(await readFile(PKG_URL, 'utf8'));

describe('AGENTS.md drift guard (the doc ships with the package — it must not rot)', () => {
  test('ships with the package: listed in package.json files', async () => {
    const pkg = await readPkg();
    assert.ok(
      pkg.files.includes('AGENTS.md'),
      'package.json "files" must include AGENTS.md (npm auto-includes only README/LICENSE)',
    );
    assert.ok(
      pkg.files.includes('UPGRADING.md'),
      'package.json "files" must include UPGRADING.md: AGENTS.md links to it',
    );
  });

  test('every full-name subpath mentioned exists in the exports map', async () => {
    const doc = await readAgents();
    const pkg = await readPkg();
    const mentioned = [
      ...doc.matchAll(
        /@adaptivestone\/framework-module-resize(\/[A-Za-z0-9./_-]+\.js)/g,
      ),
    ].map((m) => `.${m[1]}`);
    assert.ok(
      mentioned.length >= 2,
      'AGENTS.md should mention driver subpaths',
    );
    for (const sub of mentioned) {
      assert.ok(
        sub in pkg.exports,
        `AGENTS.md names an unexported subpath: ${sub}`,
      );
    }
  });

  test('every value imported from the main entry in snippets is a real export', async () => {
    const doc = await readAgents();
    const names = [
      ...doc.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*'@adaptivestone\/framework-module-resize'/g,
      ),
    ]
      .flatMap((m) => m[1].split(','))
      .map((n) => n.trim())
      .filter((n) => n.length > 0 && !n.startsWith('type '));
    assert.ok(
      names.length >= 1,
      'AGENTS.md should import from the main entry in snippets',
    );
    for (const name of names) {
      assert.ok(
        name in mainEntry,
        `AGENTS.md imports a name the main entry does not export: ${name}`,
      );
    }
  });

  test('every value imported from …/framework.js or …/drivers/mongo.js in snippets is a real export of that entry', async () => {
    const doc = await readAgents();
    const entries: Record<string, Record<string, unknown>> = {
      '/framework.js': await import('./framework/index.ts'),
      '/drivers/mongo.js': await import('./drivers/mongo/index.ts'),
    };
    const imports = [
      ...doc.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*'@adaptivestone\/framework-module-resize(\/framework\.js|\/drivers\/mongo\.js)'/g,
      ),
    ].flatMap((m) =>
      m[1]
        .split(',')
        .map((n) => n.trim())
        .filter((n) => n.length > 0 && !n.startsWith('type '))
        .map((name) => ({ name, subpath: m[2] })),
    );
    assert.ok(
      imports.length >= 2,
      'AGENTS.md should import from …/framework.js or …/drivers/mongo.js in snippets',
    );
    for (const { name, subpath } of imports) {
      assert.ok(
        name in entries[subpath],
        `AGENTS.md imports a name ${subpath} does not export: ${name}`,
      );
    }
  });
});

describe('AGENTS.md stays what a new integration needs', () => {
  test('it holds at most 3,000 words, counted as wc -w does', async () => {
    const words = (await readAgents()).split(/\s+/).filter(Boolean).length;
    assert.ok(
      words <= 3000,
      `AGENTS.md has ${words} words: move detail to README.md or UPGRADING.md`,
    );
  });

  test('every code it names is a real code', async () => {
    const named = (await readAgents()).match(/\bRESIZE_[A-Z0-9_]+\b/g) ?? [];
    assert.deepEqual(
      [...new Set(named)]
        .filter((code) => !RESIZE_ERROR_CODES.has(code))
        .sort(),
      ['RESIZE_PUBLIC_BASE_URL'], // the scaffold's environment variable
    );
  });

  test('its local-files snippet is the recipe serveLocalFiles.test.ts runs on the framework server', async () => {
    const flat = (text: string) => text.replace(/\s+/g, ' ');
    const tested = await readFile(
      new URL('./framework/serveLocalFiles.test.ts', import.meta.url),
      'utf8',
    );
    const recipe = /const bootHttp: BootHttpHook = [\s\S]*?\n\};/.exec(
      tested,
    )?.[0];
    assert.ok(recipe, 'serveLocalFiles.test.ts holds no bootHttp recipe');
    const doc = flat(await readAgents());
    assert.ok(doc.includes(flat(recipe)), 'AGENTS.md lacks the tested recipe');
    assert.ok(doc.includes('new Server({ folders, bootHttp })'));
  });

  test('the migration commands it names exist in the framework, and its snippet runs on the oldest one', async () => {
    const doc = await readAgents();
    assert.match(doc, /ResizeTask\.createIndexes\(\)/);
    // getModelOrThrow first ships in framework 5.2.2, and the peer range starts at 5.1.0.
    assert.ok(!doc.includes('getModelOrThrow'), 'getModelOrThrow');
    // The framework's CLI names a command by its file under dist/commands, in lower case.
    const commands = new URL(
      'commands/migration/',
      import.meta.resolve('@adaptivestone/framework/server.js'),
    );
    const files = readdirSync(commands).map((file) => file.toLowerCase());
    const named = [...doc.matchAll(/npm run cli migration\/(\w+)/g)];
    assert.ok(named.length >= 2, 'AGENTS.md should name both commands');
    for (const [, name] of named) {
      assert.ok(files.includes(`${name}.js`), `migration/${name}`);
    }
  });

  test('every method it calls on the Resizer exists', async () => {
    const doc = await readAgents();
    const called = new Set(
      [...doc.matchAll(/\b(?:resizer|getResizer\(\))\.(\w+)\(/g)].map(
        (m) => m[1],
      ),
    );
    assert.ok(called.size >= 8, 'AGENTS.md should show the Resizer in use');
    for (const name of called) {
      assert.ok(
        name in mainEntry.Resizer.prototype,
        `AGENTS.md calls a method the Resizer does not have: ${name}`,
      );
    }
  });
});
