// Named pipeline definitions are immutable snapshots shared by the reader and renderer.
import type { Pipeline } from './contracts/pipeline.ts';
import { ResizeConfigError } from './errors.ts';

const EMPTY_PIPELINE: Pipeline = Object.freeze({});

export class PipelineRegistry {
  readonly #pipelines = new Map<string, Pipeline>();

  constructor(pipelines: Record<string, Pipeline> = {}) {
    for (const [name, pipeline] of Object.entries(pipelines)) {
      const invalid = (message: string): never => {
        throw new ResizeConfigError(`resize: pipeline '${name}': ${message}`, {
          code: 'RESIZE_CONFIG_INVALID',
        });
      };
      if (
        !pipeline ||
        typeof pipeline !== 'object' ||
        Array.isArray(pipeline)
      ) {
        invalid('expected a pipeline object');
      }
      // Reject the removed spelling even when undefined or inherited. Silently dropping a
      // watermark/redaction during an upgrade would publish different pixels under its recipe.
      if ('variantSteps' in pipeline) {
        invalid('`variantSteps` was removed; use `steps`');
      }
      if (
        pipeline.version !== undefined &&
        typeof pipeline.version !== 'string'
      ) {
        invalid('version must be a string');
      }
      if (
        pipeline.serveStale !== undefined &&
        typeof pipeline.serveStale !== 'boolean'
      ) {
        invalid('`serveStale` must be a boolean');
      }
      const copy: Pipeline = { ...pipeline };
      const validate = (key: 'steps' | 'beforeSteps') => {
        const list = pipeline[key];
        if (
          list !== undefined &&
          (!Array.isArray(list) ||
            list.some((step) => typeof step !== 'function'))
        ) {
          invalid(`invalid ${key}`);
        }
      };
      validate('steps');
      validate('beforeSteps');
      if (pipeline.steps !== undefined) {
        copy.steps = [...pipeline.steps];
        Object.freeze(copy.steps);
      }
      if (pipeline.beforeSteps !== undefined) {
        copy.beforeSteps = [...pipeline.beforeSteps];
        Object.freeze(copy.beforeSteps);
      }
      this.#pipelines.set(name, Object.freeze(copy));
    }
  }

  get(name: string): Pipeline {
    return this.#pipelines.get(name) ?? EMPTY_PIPELINE;
  }
  has(name: string): boolean {
    return name === 'default' || this.#pipelines.has(name);
  }
}
