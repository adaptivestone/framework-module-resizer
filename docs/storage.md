# Revisioned media writes and cleanup

Every upload and adoption returns an opaque `original.sourceRevision`. Persist it unchanged. A
replacement gets a new revision even when the storage address and dimensions stay the same. Prefer
a new storage key too. Host metadata that affects pixels must be followed by an invalidation in
the affected scope. Backfill a revision for each existing original before requesting profiles.

The media schema now includes `original.sourceRevision`, `previews[].sourceRevision`,
`previews[].generation`, `previews[].profileStamp`, `resizeGenerations` and `resizeCleanup`.
Spread the current `resizeMediaSchemaFragment` and keep `minimize: false`. Include
`resizeMediaPaths` in projections. `MongoMediaStore.verify()` checks revision fields,
`original.storageRef` and the shapes of `previews` and `resizeCleanup`. For either list,
use document arrays, arrays of `Mixed` or a `Mixed` field. Cleanup rows carry `id`,
`resizer`, `pipeline`, `notBefore` (a date) and `ref`. Store locators in `Mixed` or
declare fields matching the storage driver. Check a custom locator with an actual write
and read because schema verification cannot infer the driver's keys or scalar type. If the
preview schema declares `actualWidth` or `actualHeight`, use `Number`, `Double`, `Int32` or
`Mixed`. These optional paths may be absent in older schemas. `read` returns numbers for all of
them. The `preview` in an `ensure` report is the stored row itself, so with `Double` convert its
dimensions with `Number()`.

`loadMedia` returns `LoadedMedia | null`. Keep `previews: []` on a new record and preserve
`resizeGenerations` when loading. An explicit `{}` means the stored generation is zero.
If counters are absent, `readAndQueue` reloads once before dispatch and checks the source
revision. A partial snapshot must never double as the driver's authoritative record.

`MediaStore.commit({ mediaId, expected, rows, backfillDims?, cleanup? })` replaces the old two-phase
append/replace persistence for all stores. One atomic document update checks

- the original's `sourceRevision`;
- the Resizer-wide and pipeline-specific invalidation counters captured before downloading;
- the signature pairs observed on the targeted identities, preventing an older recipe from
  overwriting a newer recipe of the same source.

The result contains `status: 'committed' | 'superseded' | 'gone'`, `stored` and `removed`. A
superseded or deleted media receives neither rows nor dimension backfill. A source with no stored
dimensions receives the measured pair only while that same source revision is still current.
Generation keys encode Resizer/pipeline names as hex JSON, so dots and dollars in names cannot turn
into database field paths. The helpers in `helpers/mediaRevision.ts` capture these expectations;
custom stores may use their own representation while keeping the same atomic semantics.

When a measurement supplies missing dimensions, inline `ensure` returns `alreadyReady`
for any variant it can now prove fresh, even alongside newly created variants.

`invalidatePreviews({ mediaId, resizer, pipeline?, cleanup? })` increments the pipeline counter, or
the Resizer counter when `pipeline` is omitted, and removes the scope's rows in the same write.
It must increment even when there are no previews. Work begun before invalidation cannot publish
afterward. Other Resizers and pipelines keep their own counters. An inline attempt that
lost this race returns `superseded` for the affected entries. Reload the document to read
current rows. Commands never modify the caller's snapshot.

Ordinary replacement and invalidation persist deletion requests in `resizeCleanup` in the same
write that removes the rows. Mongo sets `notBefore` from its server clock at the write plus
`cleanupRetentionMs` (24 hours by default). Custom stores receive an absolute `notBefore` Date
calculated on the application clock when the write is requested. With zero retention, and in
`revoke`, `notBefore` is the Unix epoch, so the entry is due on every clock. Size this retention
for cached pages and delayed image loading. Keep
`cleanup: false` when files are shared across documents or databases. A custom storage implements
`delete` only when uploads have unique object addresses.

Call `resizer.drainCleanup({ mediaId, now?, limit? })` from a scheduled maintenance job for each
media with pending entries. The default limit is 100. It reads the media again before deleting,
keeps objects still named by any preview or the original, and acknowledges only successful
deletes. Failed deletes remain persisted for retry. Concurrent drain calls are safe because
deleting a missing object is success. `now` supports a host's clock and deterministic tests.
With Mongoose, omitting `now` evaluates due entries using the server clock. An explicit `now`
uses the supplied Date. A custom model without `aggregate` cannot read the server time, so the
application clock decides there. Account for clock differences when selecting media by
`notBefore` in a host job.
The host can find media to drain by querying `resizeCleanup.notBefore` and should index that path
if the collection is large. No background timer or external queue is started automatically.

Mongo rotates a due batch when more records are waiting than the drain limit. A failed
delete remains eligible for retry while later records can make progress. Custom stores
should provide the same fairness. With zero retention, failure of the immediate drain
is logged separately from the committed write. Replacement observers still run.

For immediate security revocation use `resizer.revoke({ mediaId, pipeline? })`. It increments the
generation before deleting, then drains the affected URLs with no retention delay. It needs a
revision-capable store and storage with `delete`. A pipeline-specific revocation leaves other
pipelines' pending entries untouched, including entries already due. A CDN may still hold a cached
copy: invalidate that cache separately when immediate external revocation is required.

When deleting the media document, pass its committed deletion pre-image to `deleteMedia()`,
including `resizeCleanup`, so deferred refs are not lost with the document. Keep a storage sweep
for uploads whose process crashed before commit, unknown write acknowledgements and permanently
failed operations. Unpublished uploads rejected by a revision fence can be reclaimed immediately.
Never reuse or adopt a preview's own storage object as an original.

Custom stores must implement `loadMedia`, `commit` and `invalidatePreviews`. For automatic
cleanup implement `pendingCleanup` and `acknowledgeCleanup` as well.
Keep pending deletion entries across restarts.
