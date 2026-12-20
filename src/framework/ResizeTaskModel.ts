// The package-owned `ResizeTask` model for framework apps. The host's scaffolded
// `src/models/ResizeTask.ts` is a one-line `class ResizeTask extends ResizeTaskModel {}` shim, so the
// framework's filename-keyed loader registers `getModel('ResizeTask')`. The fields and indexes come
// from drivers/mongo/schemas.ts, the same source createResizeModels() uses.
//
// Exported from `…/framework.js` and directly from `…/framework/ResizeTaskModel.js`.
// It must stay a literal `class … extends BaseModel`: the loader checks
// `prototype instanceof BaseModel`, and `npm run gen` parses the superclass's defining file.
// The scaffold's direct model import lets codegen find that BaseModel ancestor and type the shim.

import type { GetModelTypeFromClass } from '@adaptivestone/framework/modules/BaseModel.js';
import { BaseModel } from '@adaptivestone/framework/modules/BaseModel.js';
import {
  resizeTaskFields,
  resizeTaskIndexes,
} from '../drivers/mongo/schemas.ts';

export default class ResizeTaskModel extends BaseModel {
  // Populate ref of `fileId`. A host shim re-points it: `static fileRef = 'Media'`.
  static fileRef = 'File';

  static get modelSchema() {
    // biome-ignore lint/complexity/noThisInStatic: a host shim's `static fileRef` override must apply
    return resizeTaskFields(this.fileRef);
  }

  static initHooks(schema: Parameters<typeof BaseModel.initHooks>[0]) {
    for (const [keys, options] of resizeTaskIndexes) {
      schema.index(keys, options);
    }
  }
}

export type TResizeTask = GetModelTypeFromClass<typeof ResizeTaskModel>;
