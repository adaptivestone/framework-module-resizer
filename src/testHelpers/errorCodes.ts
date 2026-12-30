// Every error code that a shipped file names, read from the sources: the README table and
// retryable.test.ts have a row for each.
import { readFileSync } from 'node:fs';
import { sourceFiles } from './imports.ts';

export const RESIZE_ERROR_CODES: ReadonlySet<string> = new Set(
  sourceFiles().flatMap((file) => {
    // Without comments. Limits: a `//` in a string not after `:` cuts the rest of its line, and a
    // `/*` in a string hides the code up to the next `*/`.
    const code = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    return [...code.matchAll(/'(RESIZE_[A-Z0-9_]+)'/g)].map(([, name]) => name);
  }),
);
