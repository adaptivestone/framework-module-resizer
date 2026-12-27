// Optional `as const` schema fragment the host SPREADS into its media (`File`/`Media`)
// model's `modelSchema`. It is the single source of truth for
// the `original` + full `previews[]` shapes (src/types.d.ts Original/Preview), so a
// hand-written host schemas keep revision fields and the rendered dimensions on commit.
//
// PLAIN POJO — NO imports at all (especially NO `mongoose` and NO
// `@adaptivestone/framework`, so this file loads without either): only global constructors
// (String/Number/Boolean/Date) and the 'Mixed' string alias. Where Mongoose infers loosely
// (Mixed / subdoc arrays) the HOST layers the framework's TsTypeOverride<Original> /
// TsTypeOverride<Preview[]> for exact field types — see the usage note below.
//
// Opt-in, scaffolded as a commented example: hosts may have a media model of their own.
//
// Usage in a framework host (without the framework, import it from …/drivers/mongo.js):
//   import { resizeMediaSchemaFragment } from '@adaptivestone/framework-module-resize/framework.js';
//   class File extends BaseModel {
//     static get modelSchema() {
//       return { ...existingFields, ...resizeMediaSchemaFragment } as const;
//     }
//   }
// The host schema must use minimize:false to preserve empty objects inside opaque
// refs. Framework BaseModel already defaults to this. Direct Mongoose users must
// pass { minimize: false } as the second argument to new mongoose.Schema(...).
export const resizeMediaSchemaFragment = {
  // The driver's opaque, JSON-compatible locator plus module metadata.
  original: {
    sourceRevision: { type: String },
    storageRef: { type: 'Mixed' },
    format: { type: String },
    size: { type: Number },
    contentType: { type: String },
    width: { type: Number },
    height: { type: Number },
  },
  // A generated variant (the full Preview): the database stores one of these per preview
  // identity.
  previews: [
    {
      sourceRevision: { type: String },
      generation: { type: String },
      profileStamp: { type: String },
      storageRef: { type: 'Mixed' },
      // The full preview identity (resizer:pipeline:@profile:format). The database
      // stores one row per identity, so it needs this path: strict mode would strip it.
      identity: { type: String },
      // Resizer and pipeline that generated this preview; absent means 'default'.
      resizer: { type: String },
      pipeline: { type: String },
      sizeKey: { type: String },
      actualWidth: { type: Number },
      actualHeight: { type: Number },
      format: { type: String },
      contentType: { type: String },
      // The encoded preview's size and when it was stored.
      bytes: { type: Number },
      createdAt: { type: Date },
      // Signatures of the original and the encode settings the preview was made from, so a
      // preview that no longer matches them can be told apart. Strict mode would strip them.
      origin: { type: String },
      encodeSig: { type: String },
    },
  ],
  // A present empty map is generation zero. A missing field may be a projection.
  resizeGenerations: { type: 'Mixed', default: () => ({}) },
  resizeCleanup: [
    {
      id: { type: String },
      resizer: { type: String },
      pipeline: { type: String },
      ref: { type: 'Mixed' },
      notBefore: { type: Date },
    },
  ],
} as const;

/** Module fields `read` and `readAndQueue` read. Hosts append their own:
 *  `.select(['mediaType', ...resizeMediaPaths])`. */
export const resizeMediaPaths = [
  'original',
  'previews',
  'resizeGenerations',
] as const;
