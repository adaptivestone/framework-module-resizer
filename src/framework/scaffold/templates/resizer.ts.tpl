// src/resizer.ts — construct once; import this instance in the API and worker.
// Call await resizer.verify() after server.init().
import { FrameworkResizer } from '@adaptivestone/framework-module-resize/framework.js';

export const resizer = new FrameworkResizer({
  profiles: { card: { mode: 'cover', width: 360, height: 270 } },
});

// After verify(): resizer.url(file, 'card').
// Generate: await resizer.ensure(String(file.id), 'card').
