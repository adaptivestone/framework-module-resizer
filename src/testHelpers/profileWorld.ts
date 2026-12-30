// Real profile-only integration harness: named recipes, revisioned originals and atomic media writes.
import defaultResizeConfig from '../config/resize.ts';
import type { SourceDecoder } from '../contracts/decoder.ts';
import type { ImageEngine } from '../contracts/engine.ts';
import type { MediaStore } from '../contracts/media.ts';
import type { ResizeMetrics } from '../contracts/metrics.ts';
import type { Pipeline } from '../contracts/pipeline.ts';
import type { TaskQueue } from '../contracts/taskQueue.ts';
import { createResizer } from '../factory/createResizer.ts';
import type {
  DeepPartial,
  MediaLike,
  Preview,
  ProfileCatalog,
  ProfileResult,
  ResizeConfig,
  ResizeLogger,
} from '../types.d.ts';
import { docMedia, memoryStorage, silentLogger } from './fakes.ts';

export const previewProfiles = {
  preview: {
    mode: 'inside',
    width: 32,
    height: 32,
    formats: ['webp'],
  },
} as const satisfies ProfileCatalog;

/** SVG is not in the default `upload.formats`, and the rendering tests use it. */
const withSvg = (
  config: DeepPartial<ResizeConfig> = {},
): DeepPartial<ResizeConfig> => ({
  ...config,
  upload: {
    formats: [...defaultResizeConfig.upload.formats, 'svg'],
    ...config.upload,
  },
});

export async function profileWorld(
  opts: {
    body?: Buffer;
    profiles?: ProfileCatalog;
    config?: DeepPartial<ResizeConfig>;
    pipelines?: Record<string, Pipeline>;
    engine?: ImageEngine;
    decoders?: SourceDecoder[];
    queue?: TaskQueue;
    logger?: ResizeLogger;
    metrics?: ResizeMetrics;
    wrapMedia?: (store: ReturnType<typeof docMedia>) => MediaStore;
  } = {},
) {
  const docs = new Map<string, MediaLike>();
  const files = memoryStorage({ withDelete: true });
  const baseStore = docMedia(docs);
  const media = opts.wrapMedia?.(baseStore) ?? baseStore;
  const profiles: ProfileCatalog = opts.profiles ?? previewProfiles;
  const build = (
    changes: {
      config?: DeepPartial<ResizeConfig>;
      pipelines?: Record<string, Pipeline>;
    } = {},
  ) =>
    createResizer(withSvg(changes.config ?? opts.config), {
      profiles,
      storage: files.storage,
      media,
      logger: opts.logger ?? silentLogger,
      pipelines: changes.pipelines ?? opts.pipelines,
      engine: opts.engine,
      decoders: opts.decoders,
      tasks: opts.queue,
      metrics: opts.metrics,
    });
  const images = await build();
  const doc: MediaLike = { id: 'm', previews: [] };
  docs.set('m', doc);
  if (opts.body) {
    doc.original = await images.uploadOriginal({
      body: opts.body,
      visibility: 'private',
    });
  }
  return { images, doc, docs, media, build, profiles, ...files };
}

export function createdRows(results: readonly ProfileResult[]): Preview[] {
  return results.flatMap((result) =>
    result.status === 'created' ? [result.preview] : [],
  );
}

export function statuses(results: readonly ProfileResult[]): string[] {
  return results.map((result) => result.status);
}
