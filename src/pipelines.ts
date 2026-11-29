// A Resizer's named pipelines, fixed at construction. `default` always exists: unregistered, it
// has no steps.
import type { Pipeline } from './contracts/pipeline.ts';
import { ResizeConfigError } from './errors.ts';

// Unknown pipeline name → the shared, frozen empty pipeline (no steps). One frozen
// constant avoids per-call allocation + accidental mutation of a "default".
const EMPTY_PIPELINE: Pipeline = Object.freeze({});

export class PipelineRegistry {
  readonly #pipelines: Map<string, Pipeline>;

  constructor(pipelines?: Record<string, Pipeline>) {
    this.#pipelines = new Map(Object.entries(pipelines ?? {}));
    // The read serves stale rows unless `serveStale === false`, so any other value than a boolean
    // ('false', 0, null from a JavaScript host) would serve them: refuse it here.
    for (const [name, pipeline] of this.#pipelines) {
      const serveStale: unknown = pipeline?.serveStale;
      if (serveStale !== undefined && typeof serveStale !== 'boolean') {
        throw new ResizeConfigError(
          `resize: pipeline '${name}': \`serveStale\` must be a boolean`,
          { code: 'RESIZE_CONFIG_INVALID' },
        );
      }
    }
  }

  /** Look up a pipeline; an unknown name → the shared frozen empty pipeline (no steps). */
  get(name: string): Pipeline {
    return this.#pipelines.get(name) ?? EMPTY_PIPELINE;
  }

  /** True when `name` is registered. `default` always exists: unregistered, it has no steps. */
  has(name: string): boolean {
    return name === 'default' || this.#pipelines.has(name);
  }
}
