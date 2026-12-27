import fs from 'node:fs/promises';

for (const path of ['types.d.ts', 'framework/scaffold/templates']) {
  await fs.cp(`./src/${path}`, `./dist/${path}`, { recursive: true });
}
