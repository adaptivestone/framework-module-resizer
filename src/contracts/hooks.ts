// Observers are awaited in registration order, with failures isolated per listener.
import type { Preview } from '../types.d.ts';
import type { LeasedTask } from './taskQueue.ts';

export interface HookSignatures {
  onPreviewGenerated: (
    preview: Preview,
    context: { mediaId: string },
  ) => unknown;
  /**
   * A preview file that nothing uses any more: a write replaced it, or the store refused the write
   * of a new one. With `cleanup` on the module deletes it: do not delete it here.
   */
  onPreviewReplaced: (
    removed: Preview,
    context: { mediaId: string },
  ) => unknown;
  afterTaskComplete: (task: LeasedTask) => unknown;
  onTaskFailed: (task: LeasedTask, error: unknown) => unknown;
  onTaskDeadLettered: (task: LeasedTask, error: unknown) => unknown;
}

export type HookName = keyof HookSignatures;

export type HookTaps = {
  [N in HookName]?: HookSignatures[N] | HookSignatures[N][];
};
