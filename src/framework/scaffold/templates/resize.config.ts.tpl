// src/config/resize.ts — host extension of the module defaults.
// Put environment-only changes in resize.<NODE_ENV>.ts; @adaptivestone/framework merges that file
// over this one (objects field by field) before getConfig('resize') is called.
// The default Resizer (new FrameworkResizer() without `configName`) reads its image settings,
// `storage` and `queue` from this file; another Resizer reads the same sections from its own file.
import {
  defaultFrameworkResizeConfig,
{{workerImport}}  type FrameworkResizeConfig,
} from '@adaptivestone/framework-module-resize/framework.js';

export default {
  ...defaultFrameworkResizeConfig,
  // The name of your media model. 'File' is a guess: change it if yours has another name. With a wrong
  // name, verify() throws RESIZE_CONFIG_MEDIA_MODEL_UNKNOWN.
  mediaModelName: 'File',
  // Files on the local disk. The framework serves no static files, so run something that serves
  // exactly `rootDir` at `publicBaseUrl` (guide: "Serve local files"). Never serve a folder above
  // `rootDir`: `privateRootDir` holds the private originals beside it. An override that moves
  // `rootDir` must move `privateRootDir` too: it no longer follows. Use an absolute URL when the
  // frontend is on another origin, and set RESIZE_PUBLIC_BASE_URL in every deployed environment:
  // unset, previews get http://localhost:3300/media/… URLs. For S3 in production, put in
  // resize.production.ts (npm i @aws-sdk/client-s3; credentials come from the AWS SDK's default
  // chain):
  //   storage: { driver: 's3', bucketPublic: '…', bucketPrivate: '…', publicBaseUrl: 'https://…' },
  storage: { driver: 'local', rootDir: './var/media', privateRootDir: './var/media-private',
    publicBaseUrl: process.env['RESIZE_PUBLIC_BASE_URL'] || 'http://localhost:3300/media' },
{{queueConfig}}} satisfies FrameworkResizeConfig;
// resize.<NODE_ENV>.ts holds only what it changes, so it ends with
// `satisfies Partial<FrameworkResizeConfig>` when it leaves out only top-level keys, or with
// `satisfies PartialFrameworkResizeConfig` (a type from the same framework.js) when it leaves out
// nested keys, for example only limits.sourcePixels. Likewise, a resize.ts that holds only the
// process-wide sections (no default Resizer) writes `satisfies Partial<FrameworkResizeConfig>`.
