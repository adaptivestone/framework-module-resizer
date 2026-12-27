# Queue delivery and confirmation

Mongo retains additional canonical variant payloads in the active task. Pending tasks claim the
union. A claim is a snapshot; if more demand arrives while it runs, completing that delivery makes
the durable task pending again, with a fresh attempt budget. The add/complete conditions close the
race where completion removes the active gate before an enqueue can merge its demand. No later
read or additional enqueue is needed for confirmed Mongo demand. Mongo compares all six
variant fields atomically, ignoring any older subdocument `_id`. Only genuinely new
variants advance `demandVersion`. For a duplicate, Mongo
returns the complete runnable task payload from the primary read. The dispatcher checks it
for matching variants and conflicting recipes without reading the active task again.

The worker rechecks stored coverage after a concurrent writer wins an atomic
batch. If the source and generation still match, missing variants retry. A failed
delivery with additional demand goes back to pending and emits `onTaskFailed`.
The dead-letter hook and cooldown apply only when the task actually becomes dead.

The worker renders only explicitly requested recipes matching its own catalog. When
Mongo merges two recipes for one profile and format, a matching recipe wins in either
order. If another identity only has a foreign recipe, compatible work is saved before
the worker reports `RESIZE_SIZE_INVALID`. Drain old jobs before changing recipes.

The task schema adds `demandVersion`, and each task variant identifies the `profile`,
`sizeKey`, `format`, `recipe`, `sourceRevision` and `generation`. Geometry comes from the
worker's compiled profile. Switch a copied task schema to a subclass of `ResizeTaskModel` before
starting workers. Every custom task queue must retain the complete canonical preview payload.

SQS and other brokers without a durable queryable task row use a gate per canonical request
payload, carried as `gateKey` alongside `gateOwner`. Identical hot requests share that gate. A
distinct size, recipe, revision or generation is sent immediately rather than suppressed by an
unrelated task. Overlapping distinct payload sets can repeat work, as can a backlog longer than
`gateTtlMs`; delivery remains at least once. This does not promise broker-side union or exactly once
execution. Media commits provide the correctness fence; broker gates reduce duplicate work only.

Queue timing adds `enqueueTimeoutMs` (250 ms) and `operationTimeoutMs` (30,000 ms). The enqueue
budget bounds routing, lock acquisition and sending; active-task confirmation has the same bound.
The worker budget bounds claim, completion, failure and release. Configure the worker operation
budget above a broker's long poll. `RESIZE_QUEUE_TIMEOUT` is retryable and means an unknown
mutation outcome: cancellation or an absent reply does not prove a remote write did not happen.
Reads preserve stored previews and report enqueue as unconfirmed when that budget expires.
After an uncertain lock acquisition or send, the dispatcher makes a bounded best-effort
attempt to shorten its own lock to one lease or the gate TTL, whichever is shorter.
This uses a fresh cancellation signal and does not extend the caller's enqueue budget.

Queue and lock mutations receive optional `{ signal }`; drivers should propagate it to I/O and
must preserve fencing when a cancellation races a write. A driver that ignores cancellation still
cannot hold its caller indefinitely. Broker drivers must round-trip `gateKey` and `gateOwner`.

The worker counts time spent in `claim` against the initial lease. If half the lease or
less remains, it confirms ownership with a bounded `renew` before starting the handler.
This can add one renewal after a long SQS poll. A refused, late or uncertain confirmation
leaves the task for redelivery.

Heartbeats are serialized and bounded by both the operation budget and the last confirmed lease.
An uncertain renewal is never overlapped with another request. Once the last confirmed lease
expires, the handler is aborted and the delivery makes no completion, failure or gate mutation.
Mongo extensions use `$max` so a delayed earlier renewal cannot shorten a newer lease. These
bounds use monotonic time locally; timeouts and lease loss do not cancel arbitrary host code.
