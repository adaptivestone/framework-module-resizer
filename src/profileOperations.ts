import type { Catalog, CompiledProfile } from './catalog.ts';
import type { MediaStore } from './contracts/media.ts';
import type { ResizeMetrics } from './contracts/metrics.ts';
import type { ResizeStorage } from './contracts/storage.ts';
import { type Dispatcher, noQueueResult } from './dispatcher.ts';
import { ResizeSetupError } from './errors.ts';
import { isModuleError, logNeverThrow } from './helpers/log.ts';
import { generationOf } from './helpers/mediaRevision.ts';
import { requireMediaId } from './images.ts';
import type { CompiledVariant } from './plan.ts';
import type { Processor } from './processor.ts';
import type {
  EnsureOptions,
  MediaInput,
  MediaLike,
  Preview,
  PreviewReport,
  PreviewScope,
  ProfileRead,
  ProfileResult,
  ResizeLogger,
} from './types.d.ts';

/** Preserve per-variant failures and distinguish accepted work from visible output. */
export function previewReport<Name extends string>(
  results: ProfileResult<Name>[],
): PreviewReport<Name> {
  const issues = results.filter((entry) => 'reason' in entry);
  return {
    ok: issues.length === 0,
    ready:
      results.length > 0 &&
      results.every(
        ({ status }) => status === 'created' || status === 'alreadyReady',
      ),
    issues,
    results,
  };
}

interface Services {
  catalog: Catalog;
  processor: Processor;
  storage: ResizeStorage;
  media: MediaStore;
  name: string;
  metrics: ResizeMetrics;
  logger: ResizeLogger;
  queueName: string;
  dispatcher: () => Dispatcher | undefined;
}

interface Cell {
  scope: PreviewScope;
  variant: CompiledVariant;
  fresh?: Preview;
  stale?: Preview;
}

/** A hydrated Mongoose document holds a `Double` path as an object. */
const numberOf = (side: number | undefined): number | undefined =>
  side == null ? side : Number(side);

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

/** What the write of a preview is fenced by: the original's revision and its scope's generation. */
function versionOf(media: MediaLike, { scope }: Cell): string {
  return JSON.stringify([
    media.original?.sourceRevision,
    generationOf(media, scope),
  ]);
}

function failure(error: unknown): {
  status: 'failed';
  reason: string;
  retryable: boolean;
} {
  return isModuleError(error)
    ? { status: 'failed', reason: error.code, retryable: error.retryable }
    : { status: 'failed', reason: 'driver', retryable: true };
}

/** The same plan feeds the synchronous read, inline generation and durable dispatch. */
export class ProfileOperations {
  readonly #deps: Services;
  #warnedUrl = false;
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

  read(input: MediaInput, names: string | readonly string[]): ProfileRead[] {
    const media = input as MediaLike;
    return this.#view(
      media,
      this.#plan(media, this.#deps.catalog.select(names)),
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
          width: numberOf(row.actualWidth),
          height: numberOf(row.actualHeight),
        };
      } catch (error) {
        if (!this.#warnedUrl) {
          this.#warnedUrl = true;
          logNeverThrow(
            this.#deps.logger,
            'resize: storage.publicUrl failed (reported once per Resizer)',
            error,
            'warn',
          );
        }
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
    names: string | readonly string[],
    options: EnsureOptions,
    expectedRevision?: string,
  ): Promise<ProfileResult[]> {
    const { catalog, logger, media: store } = this.#deps;
    const selected = catalog.select(names);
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
      logNeverThrow(logger, 'resize: media.loadMedia failed', error);
      return all.map((key) => ({ ...key, ...failure(error) }));
    }
    if (
      !media ||
      (expectedRevision !== undefined &&
        media.original?.sourceRevision !== expectedRevision)
    ) {
      return all.map((key) => ({
        ...key,
        status: 'superseded',
        reason: media ? 'superseded' : 'gone',
        retryable: false,
      }));
    }
    if (requireMediaId(media) !== mediaId) {
      throw new ResizeSetupError('resize: store returned another media id', {
        retryable: false,
      });
    }
    const cells = this.#plan(media, selected);
    // Taken now: a store's cached document can change in place during the render.
    const versions = cells.map((cell) => versionOf(media, cell));
    const results = await this.#execute(media, mediaId, cells, options);
    const refused = results.map((entry) => entry.status === 'superseded');
    if (!refused.includes(true)) {
      return results;
    }
    // The store refuses a whole batch when another writer stored one of its previews first. The
    // others are still wanted, unless the original or their generation changed. Any other refusal
    // is final: a second render would meet it again.
    const now = await Promise.try(() => store.loadMedia(mediaId)).catch(
      (error) => {
        logNeverThrow(logger, 'resize: media.loadMedia failed', error);
        return null;
      },
    );
    if (!now) {
      return results;
    }
    const cellsNow = this.#plan(now, selected);
    const wanted = cellsNow.map(
      (cell, i) => refused[i] && versionOf(now, cell) === versions[i],
    );
    if (!cellsNow.some((cell, i) => wanted[i] && cell.fresh)) {
      return results;
    }
    const again = await this.#execute(
      now,
      mediaId,
      cellsNow.filter((_, i) => wanted[i]),
      options,
    );
    return results.map((entry, i) =>
      wanted[i] ? (again.shift() ?? entry) : entry,
    );
  }

  /** Keep the caller's view even when dispatch needs to recover omitted generation counters. */
  async readAndQueue(
    input: MediaInput,
    names: string | readonly string[],
    queue: string | undefined,
    canDispatch: boolean,
  ) {
    const media = input as MediaLike;
    const cells = this.#plan(media, this.#deps.catalog.select(names));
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
    const options = { mode: 'queue', queue } as const;
    // A legacy record and a partial projection can both lack counters. Only the
    // store can distinguish them. Never enqueue a replacement source on an old read.
    const source = sourceOf(media);
    const demand =
      canDispatch &&
      media.resizeGenerations == null &&
      'sourceRevision' in source &&
      cells.some((cell) => !cell.fresh)
        ? await this.ensure(id, names, options, source.sourceRevision)
        : await this.#execute(media, id, cells, options);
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
        if (!isModuleError(error)) {
          // The report says only `driver`.
          logNeverThrow(
            this.#deps.logger,
            `resize ensure: the ${options.mode} request for media ${mediaId} failed`,
            error,
          );
        }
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
