// Extension contracts. Concrete drivers have isolated subpaths for optional peers.
export {
  type DecodeBox,
  type RenderOptions,
  SourceDecoder,
  type SourceInfo,
} from './contracts/decoder.ts';
// The driver factories: how a config section becomes a part (`fromConfig` on a registered driver).
export type {
  DatabaseDriver,
  DatabaseParts,
  DriverContext,
  DriverRegistry,
  QueueDriver,
  QueueDriverContext,
  QueueEntry,
  QueueSection,
  StorageDriver,
} from './contracts/drivers.ts';
// The image engine: what resizes and encodes. A host passes its own as `engine`.
export {
  type EncodedImage,
  type EncodeRequest,
  type EngineCallOptions,
  type EngineVerification,
  ImageEngine,
  type ResizeRequest,
} from './contracts/engine.ts';
export { type LockOperationOptions, LockStore } from './contracts/locks.ts';
export {
  type LoadedMedia,
  type MediaCommit,
  type MediaCommitResult,
  type MediaInvalidation,
  type MediaInvalidationResult,
  MediaStore,
  type MediaWriteExpectation,
} from './contracts/media.ts';
export {
  type MetricContext,
  type MetricLabels,
  ResizeMetrics,
} from './contracts/metrics.ts';
export {
  ResizeStorage,
  type StorageDownloadOptions,
  type StorageUploadArgs,
} from './contracts/storage.ts';
export {
  type ClaimedTask,
  type ClaimOptions,
  type FailOptions,
  type LeasedTask,
  type NewTask,
  type QueueOperationOptions,
  type TaskAddResult,
  type TaskEvent,
  type TaskEventHandler,
  TaskQueue,
} from './contracts/taskQueue.ts';
// The default engine.
export { SharpEngine } from './engines/sharp.ts';
export {
  LogMetrics,
  type LogMetricsOptions,
  NoopMetrics,
} from './metrics.ts';
export {
  carrierOf,
  type Route,
  RoutingTaskQueue,
  type RoutingTaskQueueOptions,
} from './routing.ts';
export type {
  CoordinationOptions,
  DatabaseQueueConfig,
  DeferredDelete,
  EnqueueReceipt,
  FrameworkWorkerConfig,
  LocalStorageConfig,
  MediaLike,
  MissingPreview,
  MongoDatabaseConfig,
  OriginalFormat,
  PreviewFormat,
  PreviewScope,
  QueueConfig,
  QueueTimingOptions,
  ResizeConfig,
  ResizeEventBus,
  ResizeFailOn,
  ResizeLimits,
  ResizeLogger,
  S3StorageConfig,
  SqsQueueConfig,
  StorageConfig,
  StorageRef,
} from './types.d.ts';
