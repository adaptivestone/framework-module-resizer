// Compile once at startup. Only this catalog can turn a profile name into a
// render request. In particular a queue payload cannot supply its own geometry.
import type { ImageEngine } from './contracts/engine.ts';
import { ResizeConfigError, ResizeSetupError } from './errors.ts';
import type { PipelineRegistry } from './pipelines.ts';
import {
  canonicalJson,
  encodeSignature,
  qualityIndependentSignature,
  shortHash,
} from './signatures.ts';
import type {
  ProfileCatalog,
  ProfileGeometry,
  ProfileVariant,
  ResizeConfig,
} from './types.d.ts';

export type CompiledVariant = ProfileVariant;

export interface CompiledProfile {
  name: string;
  pipeline: string;
  allowStale: boolean;
  variants: readonly CompiledVariant[];
}

function invalid(name: string, reason: string): never {
  throw new ResizeConfigError(`resize profile '${name}': ${reason}`, {
    code: 'RESIZE_CONFIG_INVALID',
  });
}

function geometryOf(
  name: string,
  input: ProfileGeometry,
  cap: number,
): ProfileGeometry {
  const mode = input?.mode;
  if (!['inside', 'cover', 'width', 'height'].includes(mode)) {
    invalid(name, 'unknown geometry mode');
  }
  if (input.upscale !== undefined && typeof input.upscale !== 'boolean') {
    invalid(name, 'upscale must be a boolean');
  }
  const dimension = (side: string, value: number) => {
    if (!Number.isSafeInteger(value) || value < 1 || value > cap) {
      invalid(name, `${side} must be an integer from 1 to ${cap}`);
    }
    return value;
  };
  const upscale = input.upscale ?? false;
  if (input.mode === 'width') {
    if ('height' in input) {
      invalid(name, 'width mode cannot specify height');
    }
    return { mode: 'width', width: dimension('width', input.width), upscale };
  }
  if (input.mode === 'height') {
    if ('width' in input) {
      invalid(name, 'height mode cannot specify width');
    }
    return {
      mode: 'height',
      height: dimension('height', input.height),
      upscale,
    };
  }
  return {
    mode: input.mode,
    width: dimension('width', input.width),
    height: dimension('height', input.height),
    upscale,
  };
}

export class Profiles {
  readonly #profiles = new Map<string, CompiledProfile>();
  get formats(): string[] {
    return [
      ...new Set(
        [...this.#profiles.values()].flatMap((p) =>
          p.variants.map((v) => v.format),
        ),
      ),
    ];
  }
  constructor(
    input: ProfileCatalog,
    config: ResizeConfig,
    pipelines: PipelineRegistry,
    engine: ImageEngine,
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      invalid('catalog', 'expected a profile map');
    }
    for (const [name, spec] of Object.entries(input)) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        invalid(name, 'use letters, digits, underscores or hyphens');
      }
      if (!spec || !Array.isArray(spec.formats) || !spec.formats.length) {
        invalid(name, 'expected a non-empty list of formats');
      }
      const pipeline = spec.pipeline ?? 'default';
      if (!pipelines.has(pipeline)) {
        invalid(name, `unknown pipeline '${pipeline}'`);
      }
      if (
        spec.stale !== undefined &&
        spec.stale !== 'never' &&
        spec.stale !== 'same-source-and-pipeline'
      ) {
        invalid(name, 'invalid stale policy');
      }
      const steps = pipelines.get(pipeline);
      const geometry = Object.freeze(
        geometryOf(name, spec.geometry, config.limits.resultDimension),
      );
      const inside = geometry.mode === 'inside';
      const variants: CompiledVariant[] = [];
      for (const format of new Set(spec.formats)) {
        if (
          typeof format !== 'string' ||
          !Object.hasOwn(config.encode.formats, format) ||
          !engine.formats.includes(format)
        ) {
          invalid(name, `format '${format}' is not configured or supported`);
        }
        const animated =
          engine.animatedFormats.includes(format) && config.animated;
        // Quality is the only setting allowed to differ for a stale response.
        const stamp = shortHash(
          canonicalJson({
            geometry,
            pipeline,
            version: steps.version,
            engine: engine.id,
            animated,
            before: steps.beforeSteps?.length ?? 0,
            after: steps.steps?.length ?? 0,
            settings: qualityIndependentSignature(config, {
              format,
              fit: inside,
              animated,
            }),
          }),
        );
        variants.push(
          Object.freeze({
            profile: name,
            sizeKey: `@${name}`,
            format,
            geometry,
            profileStamp: stamp,
            recipe: encodeSignature(config, {
              format,
              fit: inside,
              version: stamp,
              animated,
            }),
          }),
        );
      }
      this.#profiles.set(name, {
        name,
        pipeline,
        allowStale:
          spec.stale === 'same-source-and-pipeline' &&
          steps.serveStale !== false,
        variants,
      });
    }
  }

  select(names: readonly string[]): CompiledProfile[] {
    if (!Array.isArray(names)) {
      invalid('catalog', 'expected a list of profile names');
    }
    return [...new Set(names)].map((name) => {
      const profile = this.#profiles.get(name);
      if (!profile) {
        throw new ResizeSetupError(`resize: unknown profile '${name}'`, {
          code: 'RESIZE_SIZE_INVALID',
          retryable: false,
        });
      }
      return profile;
    });
  }

  find(
    pipeline: string,
    sizeKey: string,
    format: string,
  ): CompiledVariant | undefined {
    const profile = this.#profiles.get(sizeKey.slice(1));
    return profile?.pipeline === pipeline
      ? profile.variants.find(
          (v) => v.format === format && v.sizeKey === sizeKey,
        )
      : undefined;
  }
}
