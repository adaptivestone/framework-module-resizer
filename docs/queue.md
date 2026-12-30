# Queues

How a queued task behaves, and how to write your own task queue, lock store or queue driver. The contracts are abstract classes in `@adaptivestone/framework-module-resize/drivers.js`. Extend one, or pass any object of the same shape.

## Delivery

| | MongoDB | SQS |
|---|---|---|
| Same request again | Joins the active task | Held back by a lock until the task ends, or for `coordination.gateTtlMs` while it waits |
| Another profile of the same media | Joins the active task, also while a worker runs it | A task of its own. It can run at the same time |
| Task of a crashed worker | Comes back after `leaseMs` | The same |
| After a task is dead | No new task for `coordination.cooldownMs` | The same, for that request |
| Database or broker answers too late | `unconfirmed` in the report. The task may still exist | The same |

- **A task can run more than once.** This is safe: the media store refuses a write for an old original, and a second run replaces the same previews.
- **A task names profiles, not sizes.** The worker takes the sizes and settings from its own code. When its profile has other settings than the one in the task, it stores what still matches, and the task is dead with `RESIZE_SIZE_INVALID`. This can happen to tasks that were queued before you deployed a change of profiles or `encode`: a request after `coordination.cooldownMs` queues them again. To avoid it, let the queue run empty before the deploy.
- **A worker renews its lease** at half of `leaseMs`. When it loses the lease, it stops the task and changes nothing in the queue; the next delivery does the work.
- **A slow queue does not block a request** for longer than `enqueueTimeoutMs`. Stored previews are returned in any case.

## A task queue of your own

The module does the worker loop, the retries, the timeouts and the logs. A task queue has five methods, and each is one atomic operation:

| Method | What it must do |
|---|---|
| `add(task, { signal }?)` | Store the task and return what happened, see below |
| `claim(queue, leaseMs, signal?, { resizers }?)` | Take the oldest task that is due, for `leaseMs`: a waiting one, or one whose lease ended. Add 1 to `attempts`, set a new `token`, and return the task, or `null` when there is none |
| `renew(task, leaseMs, { signal }?)` | Extend the lease. Never shorten it |
| `complete(task, { signal }?)` | Finish the task |
| `fail(task, next, error, options?)` | `next` is `{ retryAt }`: make it due again at that time. `next` is `'dead'`: keep it for inspection and do not deliver it again |

`renew`, `complete` and `fail` return `false`, and change nothing, when `task.token` is not the current one.

- Store the task that `add()` gets completely, with `previews`, `gateOwner` and `gateKey`, and return all of it from `claim()`.
- `claim()` may wait a few seconds for a task (long poll). A stopping worker waits for it, and gives back the task that it brings. It must return or throw soon after `signal` aborts. Never claim ahead: nothing renews the lease of a task that was fetched early.
- An aborted or failed call does not prove that a write did not happen.

`add()` returns one of these:

| Result | Meaning |
|---|---|
| `{ status: 'added', taskId }` | The queue holds the complete request |
| `{ status: 'in-flight', taskId, previews }` | Only with `gatesByTask`: nothing new was stored. `previews` is the complete content of the active task `taskId`; only the previews in it count as accepted |
| `{ status: 'in-flight' }` | Only with `gatesByTask`: a dead task is cooling down. Nothing is accepted |
| `{ status: 'unconfirmed', retryable?, causeCode? }` | You do not know. `retryable: false`: calling again does not help |

Optional members:

| Member | Meaning |
|---|---|
| `gatesByTask: true` | The queue itself keeps one active task per Resizer, media, pipeline and queue, see below. Without it the Resizer needs `locks` |
| `claimFilters: true` | `claim()` returns only tasks of the Resizers in `resizers` |
| `release(task, { signal }?)` | Give the task back at once, if possible without counting the attempt. Used when a worker stops |
| `servesQueue(queue)` | `false` for a queue name that you cannot serve |
| `getTiming(queue)` | The timing keys of [`queues`](../README.md#config-reference) for that name. The others keep their defaults |
| `checkTiming(queue, timing)` | Throw for a timing that you cannot keep |
| `verify()` | Throw at startup when the queue cannot work |

**With `gatesByTask`:**

- A task is active from `add()` to `complete()`, through all its retries.
- `add()` for an active task adds the new previews to it and returns `added`. When it already holds them all, return `in-flight` with its `previews`.
- Previews that are added while a worker runs the task must not get lost. `complete()` makes the task due again for them. `fail(task, 'dead', …)` does too: call `options.onContinued()` and return `true`.
- A dead task stays active for `options.cooldownMs`. The next `add()` after that must store a new active task.

## A lock store of your own

Only a queue without `gatesByTask`, such as SQS, needs locks. A lock has a key, an owner and an end time. It only saves work: nothing breaks when one is lost.

| Method | Returns `true` when |
|---|---|
| `acquire(key, owner, ttlMs, { signal }?)` | The key was free or its lock had ended, and it is now locked. `false` for a live lock, also one of the same owner. Of several callers only one may win |
| `extend(key, owner, ttlMs, { signal }?)` | This owner has a live lock, and it now ends `ttlMs` from now |
| `release(key, owner, { signal }?)` | This owner had the lock, live or ended, and it is deleted |
| `verify()` | Optional startup check: throws when the store cannot work |

## Queues on several backends

When `queues` has entries on several backends, `resizer.tasks` is a `RoutingTaskQueue`. Get the backend of a name with `carrierOf()`:

```ts
import { carrierOf } from '@adaptivestone/framework-module-resize/drivers.js';

const queue = resizer.tasks && (await carrierOf(resizer.tasks, 'bulk')); // a MongoTaskQueue or an SqsTaskQueue
```

In code, give it one task queue per name, or a function that builds it on first use:

```ts
import { RoutingTaskQueue } from '@adaptivestone/framework-module-resize/drivers.js';

const tasks = new RoutingTaskQueue(
  { default: mongoTasks, bulk: async () => buildSqsQueue() },
  { getTiming: (queue) => (queue === 'bulk' ? { leaseMs: 300000 } : undefined) }, // for names with a function
);
```

The function must not wait for the network. If it fails, the next call runs it again.

## A queue driver by name

A queue driver builds task queues from the entries of `queues`. Register it as `drivers: { queue: { redis: RedisDriver } }`.

| Member | Meaning |
|---|---|
| `fromConfig(entries, context)` | Return the task queue that serves the names in `entries`. Do not wait for the network |
| `backendOf(section)` | Optional. A string: entries with the same string share one task queue. By default all entries of the driver do |
| `validate(entries, { where })` | Optional. Check all entries, and throw a `ResizeConfigError` for a wrong one |

An entry is `{ name, section, timing }`: the queue name, its section in the config and its complete timing. `context` has `logger`, `where` and `database`, the parts of the config's `database` section. `backendOf` and `validate` are synchronous.
