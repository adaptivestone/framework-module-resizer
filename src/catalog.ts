// Compile once at startup. Only this catalog can turn a profile name into a
// render request. In particular a queue payload cannot supply its own geometry.
import type { ImageEngine } from './contracts/engine.ts';
import { ResizeConfigError, ResizeSetupError } from './errors.ts';
import { expectedOrigin, isFreshRow } from './freshness.ts';
import { generationOf } from './helpers/mediaRevision.ts';
import { getPreviewIdentity, storedPreviewRows } from './images.ts';
import type { PipelineRegistry } from './pipelines.ts';
import type { CompiledVariant } from './plan.ts';
import {
  canonicalJson,
  encodeSignature,
  qualityIndependentSignature,
  shortHash,
} from './signatures.ts';
import type {
  MediaLike,
  MissingPreview,
  Preview,
  PreviewScope,
  ProfileCatalog,
  ProfileGeometry,
  ResizeConfig,
} from './types.d.ts';

export interface CompiledProfile {
  pipeline: string;
  allowStale: boolean;
  variants: readonly CompiledVariant[];
}

const PROFILE_FIELDS = new Set([
  'mode',
  'width',
  'height',
  'upscale',
  'formats',
  'pipeline',
  'stale',
]);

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
  if (input?.mode !== 'cover' && input?.mode !== 'inside') {
    invalid(
      name,
      "use 'cover' with both sides or 'inside' with one or both sides. One-sided profiles now use encode.sharpen.inside",
    );
  }
  const { mode, width, height, upscale = false } = input;
  if (typeof upscale !== 'boolean') {
    invalid(name, 'upscale must be a boolean');
  }
  const dimension = (side: string, value?: number) => {
    if (
      value === undefined ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > cap
    ) {
      invalid(name, `${side} must be an integer from 1 to ${cap}`);
    }
    return value;
  };
  if (mode === 'inside') {
    if (height === undefined) {
      return { mode, width: dimension('width', width), upscale };
    }
    if (width === undefined) {
      return { mode, height: dimension('height', height), upscale };
    }
  }
  return {
    mode,
    width: dimension('width', width),
    height: dimension('height', height),
    upscale,
  };
}

function invalidTaskProfile(sizeKey: string | undefined) {
  return new ResizeSetupError(
    `resize: profile '${sizeKey}' does not match this worker's catalog`,
    { code: 'RESIZE_SIZE_INVALID', retryable: false },
  );
}

export class Catalog {
  readonly #profiles = new Map<string, CompiledProfile>();
  readonly #formats = new Set<string>();
  get formats(): string[] {
    return [...this.#formats];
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
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        invalid(name, 'expected a profile object');
      }
      if ('geometry' in spec) {
        invalid(
          name,
          'put mode, width, height and upscale directly on the profile',
        );
      }
      for (const field of Object.keys(spec)) {
        if (!PROFILE_FIELDS.has(field)) {
          invalid(name, `unknown field '${field}'`);
        }
      }
      const { formats = ['webp'] } = spec;
      if (!Array.isArray(formats) || !formats.length) {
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
        geometryOf(name, spec, config.limits.resultDimension),
      );
      const variants: CompiledVariant[] = [];
      for (const format of new Set(formats)) {
        if (
          typeof format !== 'string' ||
          !format.trim() ||
          !Object.hasOwn(config.encode.formats, format)
        ) {
          throw new ResizeConfigError(
            `resize profile '${name}': missing encode.formats entry for '${String(format)}'${format === 'jpg' ? ". Use 'jpeg' or also add 'jpg' to encode.flatten.formats" : ''}`,
            { code: 'RESIZE_CONFIG_FORMATS_INVALID' },
          );
        }
        if (!engine.formats.includes(format)) {
          throw new ResizeSetupError(
            `resize profile '${name}': engine '${engine.id}' does not write '${format}'`,
            { code: 'RESIZE_ENGINE_FORMAT_UNSUPPORTED' },
          );
        }
        this.#formats.add(format);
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
              mode: geometry.mode,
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
              mode: geometry.mode,
              version: stamp,
              animated,
            }),
          }),
        );
      }
      this.#profiles.set(name, {
        pipeline,
        allowStale:
          spec.stale === 'same-source-and-pipeline' &&
          steps.serveStale !== false,
        variants,
      });
    }
  }

  /** Every variant of the pipeline: they size its shared raster, and a format may be animated. */
  forDecode(pipeline: string): CompiledVariant[] {
    const variants: CompiledVariant[] = [];
    for (const profile of this.#profiles.values()) {
      if (profile.pipeline === pipeline) {
        variants.push(...profile.variants);
      }
    }
    return variants;
  }

  select(selection: string | readonly string[]): CompiledProfile[] {
    const names = typeof selection === 'string' ? [selection] : selection;
    if (!Array.isArray(names)) {
      invalid('catalog', 'expected a profile name or a list of names');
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

  #find(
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

  identity(
    scope: PreviewScope,
    variant: Pick<MissingPreview, 'sizeKey' | 'format'>,
  ): string {
    return getPreviewIdentity(scope, variant.sizeKey, variant.format);
  }

  /** A fresh row always wins. Only quality changes are eligible for stale serving. */
  splitStored(
    media: MediaLike,
    scope: PreviewScope,
    originDims?: { width: number; height: number },
  ) {
    const fresh = new Map<string, Preview>();
    const stale = new Map<string, Preview>();
    const revision = media.original?.sourceRevision;
    if (
      !Array.isArray(media.previews) ||
      !media.previews.length ||
      typeof revision !== 'string' ||
      !revision
    ) {
      return { fresh, stale };
    }
    const origin = expectedOrigin(media.original, originDims);
    if (!origin) {
      return { fresh, stale };
    }
    const generation = generationOf(media, scope);
    for (const row of storedPreviewRows(media, scope)) {
      const variant = this.#find(scope.pipeline, row.sizeKey, row.format);
      if (
        !variant ||
        row.sourceRevision !== revision ||
        row.generation !== generation ||
        row.profileStamp !== variant.profileStamp ||
        row.origin !== origin ||
        typeof row.encodeSig !== 'string' ||
        !row.encodeSig
      ) {
        continue;
      }
      const identity = this.identity(scope, variant);
      if (isFreshRow(row, { origin, encodeSig: variant.recipe })) {
        fresh.set(identity, row);
        stale.delete(identity);
      } else if (!fresh.has(identity)) {
        stale.set(identity, row);
      }
    }
    return { fresh, stale };
  }

  freshIdentities(
    media: MediaLike,
    scope: PreviewScope,
    originDims?: { width: number; height: number },
  ): Set<string> {
    return new Set(this.splitStored(media, scope, originDims).fresh.keys());
  }

  taskVariants(
    media: MediaLike,
    scope: PreviewScope,
    variants: readonly MissingPreview[],
  ) {
    const generation = generationOf(media, scope);
    const selected = new Set<CompiledVariant>();
    const otherRecipes = new Set<CompiledVariant>();
    let missingProfile: string | undefined;
    for (const variant of variants) {
      // A removed profile or format can be part of an otherwise valid merged task.
      // Reject malformed payloads before treating them as retired catalog entries.
      if (
        !variant ||
        typeof variant.profile !== 'string' ||
        !/^[A-Za-z0-9_-]+$/.test(variant.profile) ||
        variant.sizeKey !== `@${variant.profile}` ||
        typeof variant.format !== 'string' ||
        !variant.format.trim() ||
        typeof variant.recipe !== 'string' ||
        !variant.recipe.trim() ||
        typeof variant.sourceRevision !== 'string' ||
        !variant.sourceRevision.trim() ||
        typeof variant.generation !== 'string' ||
        !variant.generation.trim()
      ) {
        throw invalidTaskProfile(variant?.sizeKey);
      }
      if (
        variant.sourceRevision !== media.original?.sourceRevision ||
        variant.generation !== generation
      ) {
        continue;
      }
      const compiled = this.#find(
        scope.pipeline,
        variant.sizeKey,
        variant.format,
      );
      if (!compiled) {
        missingProfile ??= variant.sizeKey;
        continue;
      }
      // Mongo can merge demand across a settings change. The worker may only render
      // an explicitly requested local recipe, regardless of the order in the task.
      if (compiled.recipe === variant.recipe) {
        selected.add(compiled);
      } else {
        otherRecipes.add(compiled);
      }
    }
    const unmatched = [...otherRecipes].find((v) => !selected.has(v));
    const mismatchedSize = missingProfile ?? unmatched?.sizeKey;
    const mismatch = mismatchedSize
      ? invalidTaskProfile(mismatchedSize)
      : undefined;
    if (mismatch && !selected.size) {
      throw mismatch;
    }
    return { requested: [...selected], mismatch };
  }
}
