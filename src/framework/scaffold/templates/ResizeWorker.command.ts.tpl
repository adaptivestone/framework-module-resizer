// src/commands/ResizeWorker.ts — run with `npm run cli ResizeWorker`.
// Build the same Resizer in the API and worker processes.
import '../resizer.ts';

export { ResizeWorker as default } from '@adaptivestone/framework-module-resize/framework.js';
