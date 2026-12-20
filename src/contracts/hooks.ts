// Observers are awaited in registration order, with failures isolated per listener.
import type { Preview } from '../types.d.ts';
import type { LeasedTask } from './taskQueue.ts';

export type ObserverName =
  | 'onPreviewGenerated'
  | 'onPreviewReplaced'
  | 'afterTaskComplete'
  | 'onTaskFailed'
  | 'onTaskDeadLettered';
export type HookName = ObserverName;

export interface HookSignatures {
  onPreviewGenerated: (
    preview: Preview,
    ctx: Record<string, unknown>,
  ) => unknown;
  // Notification after replacement and cleanup scheduling. With cleanup enabled the
  // module owns the file's deletion. A host must not delete it again in this observer.
  onPreviewReplaced: (
    removed: Preview,
    ctx: Record<string, unknown>,
  ) => unknown;
  afterTaskComplete: (
    task: LeasedTask,
    ctx: Record<string, unknown>,
  ) => unknown;
  onTaskFailed: (
    task: LeasedTask,
    error: unknown,
    ctx: Record<string, unknown>,
  ) => unknown;
  onTaskDeadLettered: (
    task: LeasedTask,
    error: unknown,
    ctx: Record<string, unknown>,
  ) => unknown;
}

// Initial taps, per hook name: one function or an array of them, each typed by its name.
export type HookTaps = {
  [N in HookName]?: HookSignatures[N] | HookSignatures[N][];
};

// Deliberately loose: the bus stores heterogeneous taps uniformly. The PUBLIC surface
// (`hook<N>`, `HookTaps`) is typed via HookSignatures above; the bus keeps this loose type
// internally with contained casts.
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous tap signatures; typed at Resizer.hook, HookBus.add and HookTaps
export type HookFn = (...args: any[]) => unknown;
