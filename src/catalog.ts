// A stored row or a queued request can only identify a profile. The compiled catalog
// supplies every rendering parameter, including dimensions and pipeline version.
import { ResizeSetupError } from './errors.ts';
import { expectedOrigin, isFreshRow } from './freshness.ts';
import { generationOf } from './helpers/mediaRevision.ts';
import { getPreviewIdentity, storedPreviewRows } from './images.ts';
import type { CompiledVariant, Profiles } from './profiles.ts';
import type {
  MediaLike,
  MissingPreview,
  Preview,
  PreviewScope,
} from './types.d.ts';

export class Catalog {
  readonly profiles?: Profiles;

  constructor({ profiles }: { profiles?: Profiles }) {
    this.profiles = profiles;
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
      const variant = this.profiles?.find(
        scope.pipeline,
        row.sizeKey,
        row.format,
      );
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
  ): CompiledVariant[] {
    const generation = generationOf(media, scope);
    const selected = new Set<CompiledVariant>();
    for (const variant of variants) {
      if (
        variant?.sourceRevision &&
        variant.generation &&
        (variant.sourceRevision !== media.original?.sourceRevision ||
          variant.generation !== generation)
      ) {
        continue;
      }
      const compiled =
        typeof variant?.sizeKey === 'string'
          ? this.profiles?.find(scope.pipeline, variant.sizeKey, variant.format)
          : undefined;
      if (
        !compiled ||
        compiled.profile !== variant.profile ||
        compiled.recipe !== variant.recipe ||
        !variant.sourceRevision ||
        !variant.generation
      ) {
        throw new ResizeSetupError(
          `resize: profile '${variant?.sizeKey}' does not match this worker's catalog`,
          { code: 'RESIZE_SIZE_INVALID', retryable: false },
        );
      }
      selected.add(compiled);
    }
    return [...selected];
  }
}
