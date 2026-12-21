import type { Catalog } from './catalog.ts';
import type { MediaStore } from './contracts/media.ts';
import type { ResizeMetrics } from './contracts/metrics.ts';
import type { ResizeStorage } from './contracts/storage.ts';
import { type Dispatcher, noQueueResult } from './dispatcher.ts';
import { ResizeError, ResizeSetupError } from './errors.ts';
import { generationOf } from './helpers/mediaRevision.ts';
import { requireMediaId } from './images.ts';
import type { Processor } from './processor.ts';
import type { CompiledProfile, CompiledVariant, Profiles } from './profiles.ts';
import type {
  EnsureOptions,
  MediaInput,
  MediaLike,
  Preview,
  PreviewScope,
  ProfileRead,
  ProfileResult,
} from './types.d.ts';

interface Services {
  catalog: Catalog;
  profiles: Profiles;
  processor: Processor;
  storage: ResizeStorage;
  media: MediaStore;
  name: string;
  metrics: ResizeMetrics;
  queueName: string;
  dispatcher: () => Dispatcher | undefined;
}

interface Cell {
  scope: PreviewScope;
  variant: CompiledVariant;
  fresh?: Preview;
  stale?: Preview;
}

function address({ variant }: Cell) {
  return { profile: variant.profile, format: variant.format };
}

function sourceOf(media: MediaLike):
  | {
      issue:
        | 'RESIZE_NO_ORIGINAL'
        | 'RESIZE_MEDIA_REVISION_MISSING'
        | 'projection';
    }
  | { sourceRevision: string } {
  if (media.original?.storageRef == null) {
    return { issue: 'RESIZE_NO_ORIGINAL' };
  }
  const revision = media.original.sourceRevision;
  if (typeof revision !== 'string' || !revision) {
    return { issue: 'RESIZE_MEDIA_REVISION_MISSING' };
  }
  return Array.isArray(media.previews)
    ? { sourceRevision: revision }
    : { issue: 'projection' };
}

function failure(error: unknown): {
  status: 'failed';
  reason: string;
  retryable: boolean;
} {
  return ResizeError.isResizeError(error)
    ? { status: 'failed', reason: error.code, retryable: error.retryable }
    : { status: 'failed', reason: 'driver', retryable: true };
}

/** The same plan feeds the synchronous read, inline generation and durable dispatch. */
export class ProfileOperations {
  readonly #deps: Services;
  constructor(deps: Services) {
    this.#deps = deps;
  }

  #plan(media: MediaLike, selected: readonly CompiledProfile[]): Cell[] {
    const { catalog, name } = this.#deps;
    const byPipeline = new Map<string, ReturnType<Catalog['splitStored']>>();
    return selected.flatMap((profile) => {
      const scope = { resizer: name, pipeline: profile.pipeline };
      let rows = byPipeline.get(scope.pipeline);
      if (!rows) {
        rows = catalog.splitStored(media, scope);
        byPipeline.set(scope.pipeline, rows);
      }
      return profile.variants.map((variant) => {
        const identity = catalog.identity(scope, variant);
        const fresh = rows.fresh.get(identity);
        const stale = rows.stale.get(identity);
        return {
          scope,
          variant,
          fresh,
          stale: profile.allowStale ? stale : undefined,
        };
      });
    });
  }

  read(input: MediaInput, names: readonly string[]): ProfileRead[] {
    const media = input as MediaLike;
    return this.#view(
      media,
      this.#plan(media, this.#deps.profiles.select(names)),
    );
  }

  #view(media: MediaLike, cells: Cell[]): ProfileRead[] {
    const { storage, metrics } = this.#deps;
    const source = sourceOf(media);
    const result = cells.map((cell): ProfileRead => {
      const key = address(cell);
      if ('issue' in source) {
        return {
          ...key,
          status: 'unavailable',
          reason:
            source.issue === 'RESIZE_NO_ORIGINAL'
              ? 'no-original'
              : 'projection',
        };
      }
      const row = cell.fresh ?? cell.stale;
      if (!row) {
        return { ...key, status: 'missing' };
      }
      try {
        const url = storage.publicUrl(row.storageRef);
        if (!url) {
          return { ...key, status: 'unavailable', reason: 'url' };
        }
        return {
          ...key,
          status: cell.fresh ? 'ready' : 'stale',
          url,
          contentType: row.contentType,
          width: row.actualWidth,
          height: row.actualHeight,
        };
      } catch {
        return { ...key, status: 'unavailable', reason: 'url' };
      }
    });
    const counts = { ready: 0, stale: 0, missing: 0, unavailable: 0 };
    for (const entry of result) {
      counts[entry.status]++;
    }
    metrics.count(
      'resize.read',
      1,
      {
        outcome: counts.unavailable
          ? 'failed'
          : counts.missing || counts.stale
            ? 'suppressed'
            : 'ready',
      },
      counts,
    );
    return result;
  }

  async ensure(
    mediaId: string,
    names: readonly string[],
    options: EnsureOptions,
  ): Promise<ProfileResult[]> {
    const { profiles, media: store } = this.#deps;
    const selected = profiles.select(names);
    const all = selected.flatMap((p) =>
      p.variants.map((v) => ({ profile: v.profile, format: v.format })),
    );
    if (!mediaId || !['queue', 'inline'].includes(options?.mode)) {
      throw new ResizeSetupError(
        'resize ensure needs a media id and mode inline or queue',
        { retryable: false },
      );
    }
    if (!all.length) {
      return [];
    }
    let media: MediaLike | null;
    try {
      media = await store.loadMedia(mediaId);
    } catch (error) {
      return all.map((key) => ({ ...key, ...failure(error) }));
    }
    if (!media) {
      return all.map((key) => ({
        ...key,
        status: 'superseded',
        reason: 'gone',
        retryable: false,
      }));
    }
    if (requireMediaId(media) !== mediaId) {
      throw new ResizeSetupError('resize: store returned another media id', {
        retryable: false,
      });
    }
    return this.#execute(media, mediaId, this.#plan(media, selected), options);
  }

  /** A lazy read uses the host's snapshot. It does not need a second database read. */
  async readAndQueue(
    input: MediaInput,
    names: readonly string[],
    queue?: string,
  ) {
    const media = input as MediaLike;
    const cells = this.#plan(media, this.#deps.profiles.select(names));
    const view = this.#view(media, cells);
    if (!cells.length) {
      return { view, demand: [] };
    }
    let id: string;
    try {
      id = requireMediaId(media);
    } catch (error) {
      return {
        view,
        demand: cells.map((cell) => ({ ...address(cell), ...failure(error) })),
      };
    }
    const demand = await this.#execute(media, id, cells, {
      mode: 'queue',
      queue,
    });
    return { view, demand };
  }

  async #execute(
    media: MediaLike,
    mediaId: string,
    cells: Cell[],
    options: EnsureOptions,
  ): Promise<ProfileResult[]> {
    const { processor, queueName } = this.#deps;
    const results = new Map<Cell, ProfileResult>();
    const groups = new Map<string, Cell[]>();
    const source = sourceOf(media);
    if ('issue' in source) {
      return cells.map((cell) => ({
        ...address(cell),
        status: 'failed',
        reason: source.issue,
        retryable: false,
      }));
    }
    const { sourceRevision } = source;
    for (const cell of cells) {
      const key = address(cell);
      if (cell.fresh) {
        results.set(cell, {
          ...key,
          status: 'alreadyReady',
          preview: cell.fresh,
        });
      } else {
        const group = groups.get(cell.scope.pipeline) ?? [];
        group.push(cell);
        groups.set(cell.scope.pipeline, group);
      }
    }
    const execute = async ([pipeline, group]: [string, Cell[]]) => {
      const variants = group.map((c) => c.variant);
      try {
        if (options.mode === 'queue') {
          const generation = generationOf(media, group[0].scope);
          const previews = variants.map(
            ({ profile, sizeKey, format, recipe }) => ({
              profile,
              sizeKey,
              format,
              recipe,
              sourceRevision,
              generation,
            }),
          );
          const dispatcher = this.#deps.dispatcher();
          const report = dispatcher
            ? await dispatcher.enqueueConfirmed({
                mediaId,
                pipeline,
                queue: options.queue ?? queueName,
                previews,
              })
            : noQueueResult(previews);
          for (const cell of group) {
            const key = address(cell);
            const matches = (v: { sizeKey: string; format: string }) =>
              v.sizeKey === cell.variant.sizeKey && v.format === key.format;
            const receipt = report.tasks.find((t) => t.previews.some(matches));
            const issue = report.issues.find((i) => i.previews.some(matches));
            results.set(
              cell,
              receipt
                ? { ...key, status: 'accepted', taskId: receipt.taskId }
                : {
                    ...key,
                    status: 'unconfirmed',
                    reason: issue?.code ?? 'RESIZE_ENQUEUE_UNCONFIRMED',
                    retryable: issue?.retryable ?? true,
                  },
            );
          }
          return;
        }
        const result = await processor.generate(media, pipeline, variants);
        for (const cell of group) {
          const key = address(cell);
          const identity = this.#deps.catalog.identity(
            cell.scope,
            cell.variant,
          );
          const fresh = result.measuredFresh?.get(identity);
          if (fresh) {
            results.set(cell, {
              ...key,
              status: 'alreadyReady',
              preview: fresh,
            });
            continue;
          }
          if (result.variantFailures.has(identity)) {
            results.set(cell, {
              ...key,
              ...failure(result.variantFailures.get(identity)),
            });
            continue;
          }
          const row = result.created.find(
            (r) =>
              r.sizeKey === cell.variant.sizeKey && r.format === key.format,
          );
          results.set(
            cell,
            row
              ? { ...key, status: 'created', preview: row }
              : result.status === 'superseded' || result.status === 'gone'
                ? {
                    ...key,
                    status: 'superseded',
                    reason: result.status,
                    retryable: false,
                  }
                : {
                    ...key,
                    status: 'failed',
                    reason: 'variant-not-stored',
                    retryable: true,
                  },
          );
        }
      } catch (error) {
        for (const cell of group) {
          results.set(cell, {
            ...address(cell),
            ...failure(error),
            status: options.mode === 'queue' ? 'unconfirmed' : 'failed',
          });
        }
      }
    };
    // Dispatch pipelines in parallel. Inline calls keep one raster batch in memory at a time.
    if (options.mode === 'queue') {
      await Promise.all([...groups].map(execute));
    } else {
      for (const group of groups) {
        await execute(group);
      }
    }
    return cells.map((cell) => results.get(cell) as ProfileResult);
  }
}
