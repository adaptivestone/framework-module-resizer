// The shipped documents against the code: the export table, the imports in code samples, the config
// defaults and the error table. Links are checked in docLinks.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inspect } from 'node:util';
import defaultResizeConfig, {
  defaultCoordination,
  defaultQueueOptions,
} from './config/resize.ts';
import { defaultWorkerOptions } from './framework/defaults.ts';
import { RESIZE_ERROR_CODES } from './testHelpers/errorCodes.ts';
import { errorTableRows } from './testHelpers/errorTable.ts';

const PACKAGE = '@adaptivestone/framework-module-resize';
const DOCS = [
  'README.md',
  'AGENTS.md',
  'docs/render.md',
  'docs/storage.md',
  'docs/queue.md',
];

const read = (file: string): string =>
  readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const readme = read('README.md');
const manifest = JSON.parse(read('package.json')) as {
  version: string;
  exports: Record<string, string>;
};

/** The text of a `## ` section, up to the next one. */
const section = (heading: string): string => {
  const start = readme.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `README.md has no "## ${heading}"`);
  const end = readme.indexOf('\n## ', start + 1);
  return readme.slice(start, end < 0 ? undefined : end);
};

const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/.*$/gm, '$1');

/** The names of an import or export list: `{ a, type B }` gives a and B. */
const listed = (list: string): string[] =>
  list
    .split(',')
    .map((item) => item.trim().replace(/^type\s+/, ''))
    .filter(Boolean);

/** Every name an entry exports. Values come from the module, types from its source. */
async function exportedNames(subpath: string): Promise<Set<string>> {
  const file = manifest.exports[subpath]
    .replace('./dist/', './')
    .replace(/\.js$/, '.ts');
  const source = withoutComments(
    readFileSync(new URL(file, import.meta.url), 'utf8'),
  );
  assert.doesNotMatch(source, /\bexport (?:type )?\*/, `${file}: export *`);
  const names = new Set(Object.keys(await import(file)));
  for (const [, list] of source.matchAll(
    /\bexport\s+(?:type\s+)?\{([^}]*)\}/g,
  )) {
    for (const item of listed(list)) {
      names.add(item.split(/\s+as\s+/).at(-1) as string);
    }
  }
  for (const [, name] of source.matchAll(
    /\bexport\s+(?:interface|type)\s+(\w+)/g,
  )) {
    names.add(name);
  }
  return names;
}

const entries = new Map<string, Set<string>>();
for (const subpath of Object.keys(manifest.exports)) {
  entries.set(
    subpath,
    subpath === './package.json' ? new Set() : await exportedNames(subpath),
  );
}

test('the Package exports table names every entry and exactly its exports', () => {
  const documented = Object.fromEntries(
    [...section('Package exports').matchAll(/^\| `([^`]+)` \| (.*) \|$/gm)].map(
      ([, path, text]) => [
        path === PACKAGE ? '.' : path.replace('…', '.'),
        [
          ...[...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]),
          ...(text.includes('default export') ? ['default'] : []),
        ].sort(),
      ],
    ),
  );
  assert.deepEqual(
    documented,
    Object.fromEntries(
      [...entries].map(([subpath, names]) => [subpath, [...names].sort()]),
    ),
  );
});

test('every package import in a code sample names a real export', () => {
  const problems: string[] = [];
  let imports = 0;
  for (const file of DOCS) {
    for (const [fence] of read(file).matchAll(/^ *```[\s\S]*?^ *```$/gm)) {
      for (const [, list, specifier] of withoutComments(fence).matchAll(
        /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'([^']+)'/g,
      )) {
        if (specifier !== PACKAGE && !specifier.startsWith(`${PACKAGE}/`)) {
          continue;
        }
        imports += 1;
        const names = entries.get(`.${specifier.slice(PACKAGE.length)}`);
        for (const item of listed(list)) {
          if (!names?.has(item.split(/\s+as\s+/)[0])) {
            problems.push(`${file}: ${item} from ${specifier}`);
          }
        }
      }
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(imports >= 20, `only ${imports} imports read`);
});

test('every package path that a document names is in the exports map', () => {
  const unknown = DOCS.flatMap((file) =>
    [
      ...read(file).matchAll(
        /(?:…|@adaptivestone\/framework-module-resize)(\/[\w./-]+\.js(?:on)?)/g,
      ),
    ]
      .filter(([, path]) => !entries.has(`.${path}`))
      .map(([match]) => `${file}: ${match}`),
  );
  assert.deepEqual(unknown, []);
});

/** A value as the README writes it: `['jpeg']`, `{ cover: true, inside: false }`. */
const written = (value: unknown): string =>
  inspect(value, { breakLength: Number.POSITIVE_INFINITY })
    .replaceAll('[ ', '[')
    .replaceAll(' ]', ']');

test('the Config reference has every setting with its default', () => {
  const text = section('Config reference');
  const { formats, ...encode } = defaultResizeConfig.encode;
  for (const [format, options] of Object.entries(formats)) {
    assert.ok(text.includes(`  ${format}: ${written(options)},`), format);
  }
  const nested = (name: string, group: object) =>
    Object.entries(group).map(([key, value]) => [`${name}.${key}`, value]);
  const { upload, limits, encode: _, ...top } = defaultResizeConfig;
  const settings: [string, unknown][] = [
    ...nested('upload', upload),
    ...nested('encode', encode),
    ...nested('limits', limits),
    ...Object.entries({
      ...top,
      ...defaultQueueOptions,
      ...defaultCoordination,
      ...defaultWorkerOptions,
    }),
  ] as [string, unknown][];
  assert.ok(settings.length >= 25, `only ${settings.length} settings read`);
  for (const [key, value] of settings) {
    assert.ok(
      text.includes(`\n| \`${key}\` | \`${written(value)}\``),
      `${key}: ${written(value)}`,
    );
  }
});

test('the Error codes table has one row per code, in order', () => {
  const rows = errorTableRows(readme);
  assert.deepEqual(
    rows.map((row) => row.code),
    [...RESIZE_ERROR_CODES].sort(),
  );
  // A row may only say "See `CODE`." when that code's row has its own text.
  const texts = new Map(rows.map((row) => [row.code, row.text]));
  for (const { code, text } of rows.filter((row) => /^See /.test(row.text))) {
    const target = /^See `(RESIZE_[A-Z0-9_]+)`\.$/.exec(text)?.[1] ?? '';
    assert.match(texts.get(target) ?? 'See ?', /^(?!See )/, code);
  }
});

test('usage, the config and the error codes come before the cut npmjs.com makes', () => {
  const ends = ['Usage', 'Config reference', 'Error codes'].map((heading) => {
    const text = section(heading);
    return Buffer.byteLength(
      readme.slice(0, readme.indexOf(text) + text.length),
    );
  });
  assert.ok(Math.max(...ends) < 65_536, `they end at ${ends.join(', ')} bytes`);
});

test('package.json, the lockfile and the changelog name one version', () => {
  const { version } = manifest;
  const lock = JSON.parse(read('package-lock.json')) as {
    version: string;
    packages: Record<string, { version: string }>;
  };
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  // A release candidate stays under its X.Y.0 heading, and the next release's heading may go in
  // before its bump: the heading may run ahead of package.json, never behind it.
  const heading = /^# (\d+)\.(\d+)\.(\d+)$/.exec(
    read('CHANGELOG.md').split('\n')[0],
  );
  assert.ok(heading, 'CHANGELOG.md opens with # X.Y.Z');
  const [major, minor, patch] = version
    .replace(/-.*$/, '')
    .split('.')
    .map(Number);
  const [h1, h2, h3] = heading.slice(1).map(Number);
  assert.ok(
    h1 > major ||
      (h1 === major && (h2 > minor || (h2 === minor && h3 >= patch))),
    `${heading[0]} is behind ${version}`,
  );
});
