// Process defaults for framework hosts. Plain data: nothing here reads the framework.
import type { FrameworkWorkerConfig } from '../types.d.ts';

/** The worker command's settings (`worker` in src/config/resize.ts) when the file has none. */
export const defaultWorkerOptions: FrameworkWorkerConfig = {
  enabled: false,
  sharpConcurrency: 1,
  sharpCache: false,
};
