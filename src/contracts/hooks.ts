// Observers are awaited in registration order, with failures isolated per listener.
import type { Preview } from '../types.d.ts';
import type { LeasedTask } from './taskQueue.ts';

export interface HookSignatures {
  onPreviewGenerated: (preview: Preview) => unknown;
  /** Cleanup is already scheduled. The observer must not delete the file. */
  onPreviewReplaced: (removed: Preview) => unknown;
  afterTaskComplete: (task: LeasedTask) => unknown;
  onTaskFailed: (task: LeasedTask, error: unknown) => unknown;
  onTaskDeadLettered: (task: LeasedTask, error: unknown) => unknown;
}

export type HookName = keyof HookSignatures;

export type HookTaps = {
  [N in HookName]?: HookSignatures[N] | HookSignatures[N][];
};
