// Named pipeline definitions are immutable snapshots shared by the reader and renderer.
import type { Pipeline } from './contracts/pipeline.ts';
import { ResizeConfigError } from './errors.ts';
import { isRecord } from './helpers/checks.ts';

const EMPTY_PIPELINE: Pipeline = Object.freeze({});
const PIPELINE_FIELDS = new Set(['version', 'steps', 'beforeSteps']);

function isPlainObject(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export class PipelineRegistry {
  readonly #pipelines = new Map<string, Pipeline>();

  constructor(pipelines: Record<string, Pipeline> = {}) {
    // A Map or a class with getters has no entries: its steps would be left out in silence.
    if (!isPlainObject(pipelines)) {
      throw new ResizeConfigError(
        'resize: `pipelines` must be a plain object, with a pipeline under each name',
        { code: 'RESIZE_CONFIG_INVALID' },
      );
    }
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
      // Class instances can carry state used by their getters. Plain objects have no
      // such state, so unknown keys there are usually misspelled pipeline options.
      if (isPlainObject(pipeline)) {
        for (const key of Object.getOwnPropertyNames(pipeline)) {
          if (!PIPELINE_FIELDS.has(key)) {
            invalid(`unknown option '${key}'`);
          }
        }
      }
      // Read each option once, including inherited getters, before validating and
      // freezing the snapshot. Spreading the instance would omit prototype getters.
      const { version, steps, beforeSteps } = pipeline;
      if (version !== undefined && typeof version !== 'string') {
        invalid('version must be a string');
      }
      const snapshotSteps = <T>(
        list: T[] | undefined,
        key: 'steps' | 'beforeSteps',
      ): T[] | undefined => {
        if (list === undefined) {
          return undefined;
        }
        if (!Array.isArray(list)) {
          invalid(`invalid ${key}`);
        }
        const copy = [...list];
        if (copy.some((step) => typeof step !== 'function')) {
          invalid(`invalid ${key}`);
        }
        Object.freeze(copy);
        return copy;
      };
      const copy: Pipeline = {
        ...(version === undefined ? {} : { version }),
        ...(steps === undefined
          ? {}
          : { steps: snapshotSteps(steps, 'steps') }),
        ...(beforeSteps === undefined
          ? {}
          : { beforeSteps: snapshotSteps(beforeSteps, 'beforeSteps') }),
      };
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
