// src/models/ResizeTask.ts — registers the package-owned schema and indexes.
// Keep this direct import so `npm run gen` can follow the BaseModel ancestor.
import ResizeTaskModel from '@adaptivestone/framework-module-resize/framework/ResizeTaskModel.js';

// For a differently named media model, add `static fileRef = 'Media'` (default 'File').
export default class ResizeTask extends ResizeTaskModel {}
