import fs from 'node:fs/promises';

console.info('preBuild. Removing dist folder');
console.time('preBuild. Removing dist folder. Done');
await fs.rm('./dist', { recursive: true, force: true });
console.timeEnd('preBuild. Removing dist folder. Done');
