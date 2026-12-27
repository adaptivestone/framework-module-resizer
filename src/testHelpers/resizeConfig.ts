import defaultResizeConfig from '../config/resize.ts';
import type {
  DeepPartial,
  FrameworkResizeConfig,
  ResizeConfig,
} from '../types.d.ts';

type ProcessSection = 'queues' | 'worker' | 'coordination';
type TestFrameworkConfig<Overrides> = Omit<
  FrameworkResizeConfig,
  ProcessSection
> &
  ResizeConfig &
  Pick<FrameworkResizeConfig, Extract<keyof Overrides, ProcessSection>>;

function merge(base: unknown, override: unknown): unknown {
  if (Array.isArray(override)) {
    return [...override];
  }
  if (
    override &&
    typeof override === 'object' &&
    !Array.isArray(override) &&
    base &&
    typeof base === 'object' &&
    !Array.isArray(base)
  ) {
    const result = { ...(base as Record<string, unknown>) };
    for (const [key, value] of Object.entries(override)) {
      result[key] = merge(result[key], value);
    }
    return result;
  }
  return override === undefined ? base : override;
}

/**
 * Test-only: a Resizer's framework config file (the framework defaults and mediaModelName 'File')
 * with overrides. It holds no process-wide section, so any Resizer's file can be one; a test that
 * stands for src/config/resize.ts adds `queues`, `worker` or `coordination` through `override`.
 */
export function makeResizeConfig<
  Overrides extends DeepPartial<FrameworkResizeConfig> = Record<never, never>,
>(override: Overrides = {} as Overrides): TestFrameworkConfig<Overrides> {
  // Each test gets independent nested defaults; production config merging remains the
  // framework's responsibility.
  const base = structuredClone({
    ...defaultResizeConfig,
    mediaModelName: 'File',
  });
  return merge(base, override) as TestFrameworkConfig<Overrides>;
}

/** Test-only: a core image config (what `new Resizer({ config })` takes) with overrides. */
export function makeImageConfig(
  override: DeepPartial<ResizeConfig> = {},
): ResizeConfig {
  return merge(structuredClone(defaultResizeConfig), override) as ResizeConfig;
}
