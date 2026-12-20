// The in-memory stores follow the contracts tests rely on: the media store keeps one stored preview
// row per preview identity and resolves with the previews it stored; the locks honour owners, and
// clockLocks also their TTLs. MemoryTaskQueue gates by task like the database queue: one active
// task per Resizer, media, pipeline and queue. PlainTaskQueue has the SQS shape and stores every
// task.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NewTask } from '../contracts/taskQueue.ts';
import { writeExpectation } from '../helpers/mediaRevision.ts';
import type { MediaLike, Preview } from '../types.d.ts';
import {
  clockLocks,
  fakeMedia,
  MemoryTaskQueue,
  memoryLocks,
  PlainTaskQueue,
} from './fakes.ts';

const preview = (identity: string | undefined, path: string): Preview =>
  ({
    storageRef: { path },
    ...(identity === undefined ? {} : { identity }),
    sizeKey: '16x16',
    format: 'webp',
  }) as Preview;

const newTask = (over: Partial<NewTask> = {}): NewTask => ({
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'default',
  previews: [
    {
      profile: 'thumb',
      sizeKey: '@thumb',
      format: 'webp',
      recipe: 'thumb-v1',
      sourceRevision: 'source-1',
      generation: '0:0',
    },
  ],
  ...over,
});

const m1 = {
  resizer: 'default',
  mediaId: 'm1',
  pipeline: 'default',
  queue: 'default',
};

test('memoryLocks honours owners', async () => {
  const locks = memoryLocks();
  assert.equal(await locks.acquire('k', 'A', 1), true);
  assert.equal(await locks.acquire('k', 'B', 1), false);
  assert.equal(await locks.release('k', 'B'), false);
  assert.equal(await locks.extend('k', 'B', 1), false);
  assert.equal(await locks.extend('k', 'A', 1), true);
  assert.equal(await locks.release('k', 'A'), true);
  assert.equal(await locks.acquire('k', 'B', 1), true);
});

test('fakeMedia commits one row per identity atomically and replaces observed rows', async () => {
  const doc: MediaLike = {
    id: 'm1',
    original: { sourceRevision: 'v1', storageRef: { key: 'o' } },
    previews: [],
  };
  const media = fakeMedia({ docs: new Map([['m1', doc]]) });
  const a = preview('a', 'a1');
  const b = preview('b', 'b1');
  assert.deepEqual(
    await media.commit({
      mediaId: 'm1',
      expected: writeExpectation(doc, m1),
      rows: [a, b, preview('a', 'duplicate')],
    }),
    { status: 'committed', stored: [a, b], removed: [] },
  );
  const next = preview('a', 'a2');
  assert.deepEqual(
    await media.commit({
      mediaId: 'm1',
      expected: writeExpectation(doc, m1),
      rows: [next],
    }),
    { status: 'committed', stored: [next], removed: [a] },
  );
  assert.deepEqual(doc.previews, [b, next]);
});

test('fakeMedia rejects a late same-identity commit and distinguishes deleted media', async () => {
  const doc: MediaLike = {
    original: { sourceRevision: 'v1', storageRef: { key: 'o' } },
    previews: [],
  };
  const docs = new Map([['m1', doc]]);
  const media = fakeMedia({ docs });
  const expected = writeExpectation(doc, m1);
  await media.commit({
    mediaId: 'm1',
    expected,
    rows: [preview('a', 'winner')],
  });
  assert.equal(
    (
      await media.commit({
        mediaId: 'm1',
        expected,
        rows: [preview('a', 'late')],
      })
    ).status,
    'superseded',
  );
  docs.delete('m1');
  assert.equal(
    (await media.commit({ mediaId: 'm1', expected, rows: [] })).status,
    'gone',
  );
});

test('fakeMedia increments an empty invalidation generation and fences dimension-only work', async () => {
  const doc: MediaLike = {
    original: { sourceRevision: 'v1', storageRef: { key: 'o' } },
    previews: [],
  };
  const media = fakeMedia({ docs: new Map([['m1', doc]]) });
  const expected = writeExpectation(doc, m1);
  assert.equal(
    (
      await media.invalidatePreviews({
        mediaId: 'm1',
        resizer: 'default',
        pipeline: 'default',
      })
    ).status,
    'committed',
  );
  const result = await media.commit({
    mediaId: 'm1',
    expected,
    rows: [],
    backfillDims: { width: 80, height: 60 },
  });
  assert.equal(result.status, 'superseded');
  assert.equal(doc.original?.width, undefined);
});

test('fakeMedia command overrides receive the complete atomic argument', async () => {
  const calls: unknown[] = [];
  const media = fakeMedia({
    commit: async (args) => {
      calls.push(args);
      return { status: 'gone', stored: [], removed: [] };
    },
  });
  const args = {
    mediaId: 'm1',
    expected: writeExpectation(
      { original: { sourceRevision: 'v1', storageRef: { key: 'o' } } },
      m1,
    ),
    rows: [preview('a', 'a1')],
  };
  assert.equal((await media.commit(args)).status, 'gone');
  assert.deepEqual(calls, [args]);
});

test('MemoryTaskQueue gates by task: one active task per Resizer, media, pipeline and queue', async () => {
  const tasks = new MemoryTaskQueue();
  assert.equal(tasks.gatesByTask, true);
  assert.deepEqual(await tasks.add(newTask()), {
    status: 'added',
    taskId: 'task-1',
  });
  // Another request for the same media, pipeline and queue waits for the active task, whatever it
  // asks.
  assert.deepEqual(
    await tasks.add(
      newTask({
        previews: [
          {
            profile: 'large',
            sizeKey: '@large',
            format: 'webp',
            recipe: 'large-v1',
            sourceRevision: 'source-1',
            generation: '0:0',
          },
        ],
      }),
    ),
    { status: 'added', taskId: 'task-1' },
  );
  assert.equal((await tasks.add(newTask({ pipeline: 'wm' }))).status, 'added');
  assert.equal(
    (await tasks.add(newTask({ resizer: 'listings' }))).status,
    'added',
  );
  // Another queue is a new task.
  assert.deepEqual(await tasks.add(newTask({ queue: 'bulk' })), {
    status: 'added',
    taskId: 'task-4',
  });
  assert.equal(tasks.rows.length, 4);
  assert.equal(tasks.added.length, 5);
});

test('retry backoff and release keep the gate; complete opens it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const tasks = new MemoryTaskQueue();
  await tasks.add(newTask());
  const first = await tasks.claim('default', 1000);
  assert.ok(first);
  assert.equal(
    await tasks.fail(first, { retryAt: new Date(60_000) }, 'boom'),
    true,
  );
  // In the retry backoff the task still holds the gate.
  assert.deepEqual(await tasks.add(newTask()), {
    status: 'in-flight',
    taskId: 'task-1',
  });

  t.mock.timers.setTime(60_000);
  const retry = await tasks.claim('default', 1000);
  assert.ok(retry);
  assert.equal(retry.taskId, 'task-1');
  assert.equal(retry.attempts, 2);
  assert.equal((await tasks.add(newTask())).status, 'in-flight');

  // A task given back keeps the gate.
  assert.equal(await tasks.release(retry), true);
  assert.deepEqual(await tasks.add(newTask()), {
    status: 'in-flight',
    taskId: 'task-1',
  });
  assert.equal(tasks.rows.length, 1);
  assert.equal(tasks.rows[0].status, 'pending');
  assert.equal(tasks.rows[0].active, true);

  const last = await tasks.claim('default', 1000);
  assert.ok(last);
  assert.equal(last.taskId, 'task-1');
  assert.equal(await tasks.complete(last), true);
  assert.equal(tasks.rows[0].active, false);
  const next = await tasks.add(newTask());
  assert.equal(next.status, 'added');
  assert.equal(tasks.rows.length, 2);
  assert.equal(tasks.rows[1].active, true);
});

test('a dead task holds the gate until its cooldown ends; then one add takes it over', async () => {
  let now = 0;
  const tasks = new MemoryTaskQueue({ now: () => now });
  await tasks.add(newTask());
  const claimed = await tasks.claim('default', 1000);
  assert.ok(claimed);
  assert.equal(
    await tasks.fail(claimed, 'dead', 'x', { cooldownMs: 1000 }),
    true,
  );
  assert.deepEqual(await tasks.add(newTask()), {
    status: 'in-flight',
    taskId: 'task-1',
  });
  now = 999;
  assert.equal((await tasks.add(newTask())).status, 'in-flight');

  now = 1000;
  const takeover = await tasks.add(newTask());
  assert.equal(takeover.status, 'added');
  assert.equal(tasks.rows.length, 2);
  // The new task is the gate now: the next add waits for it.
  assert.deepEqual(await tasks.add(newTask()), {
    status: 'in-flight',
    taskId: tasks.rows[1].id,
  });
  assert.equal(tasks.rows.length, 2);
  const dead = tasks.rows[0];
  assert.equal(dead.status, 'dead');
  assert.equal(dead.active, false);
  assert.equal(dead.error, 'x');
  assert.equal(dead.cooldownUntil, 1000);
});

test('findActive returns only a pending or processing active task', async () => {
  const tasks = new MemoryTaskQueue({ now: () => 0 });
  assert.deepEqual(await tasks.findActive(m1), []);
  await tasks.add(newTask());
  await tasks.add(newTask({ mediaId: 'm2' }));
  const receipt = { taskId: 'task-1', previews: newTask().previews };
  assert.deepEqual(await tasks.findActive(m1), [receipt]);
  // The task of another queue is not this queue's gate.
  assert.deepEqual(await tasks.findActive({ ...m1, queue: 'bulk' }), []);

  const claimed = await tasks.claim('default', 1000);
  assert.ok(claimed);
  assert.equal(claimed.taskId, 'task-1');
  assert.deepEqual(await tasks.findActive(m1), [receipt]);

  await tasks.fail(claimed, 'dead', 'x', { cooldownMs: 1000 });
  // The dead task still holds the gate (its cooldown is running), but nothing will run it.
  assert.equal((await tasks.add(newTask())).status, 'in-flight');
  assert.deepEqual(await tasks.findActive(m1), []);
});

test('claim with resizers takes only their tasks', async () => {
  const tasks = new MemoryTaskQueue();
  assert.equal(tasks.claimFilters, true);
  await tasks.add(newTask({ resizer: 'a' }));
  await tasks.add(newTask({ resizer: 'b' }));
  const claimed = await tasks.claim('default', 1000, undefined, {
    resizers: ['b'],
  });
  assert.equal(claimed?.resizer, 'b');
  assert.equal(
    await tasks.claim('default', 1000, undefined, { resizers: ['b'] }),
    null,
  );
  // Without the option any task is claimed.
  assert.equal((await tasks.claim('default', 1000))?.resizer, 'a');
});

test('PlainTaskQueue stores every add and declares no gate, no claim filter and no findActive', async () => {
  const tasks = new PlainTaskQueue();
  assert.deepEqual(await tasks.add(newTask()), {
    status: 'added',
    taskId: 'task-1',
  });
  assert.deepEqual(await tasks.add(newTask()), {
    status: 'added',
    taskId: 'task-2',
  });
  assert.equal(tasks.rows.length, 2);
  assert.equal(tasks.added.length, 2);
  assert.equal(tasks.gatesByTask, undefined);
  assert.equal(tasks.claimFilters, undefined);
  assert.equal(tasks.findActive, undefined);
  // It ignores the claim filter: a worker may receive any Resizer's task.
  const claimed = await tasks.claim('default', 1000, undefined, {
    resizers: ['listings'],
  });
  assert.equal(claimed?.resizer, 'default');
});

test('the in-memory task queues record every claim and every lease, serve their listed names and read timing per name', async () => {
  for (const Queue of [MemoryTaskQueue, PlainTaskQueue]) {
    const timing = { leaseMs: 90_000 };
    const tasks = new Queue({
      timing,
      queueTiming: { bulk: { leaseMs: 30_000 } },
      queues: ['default', 'bulk'],
    });
    assert.equal(tasks.servesQueue('default'), true);
    assert.equal(tasks.servesQueue('bulk'), true);
    assert.equal(tasks.servesQueue('other'), false);
    assert.deepEqual(tasks.getTiming('bulk'), { leaseMs: 30_000 });
    assert.equal(tasks.getTiming('default'), timing);
    await tasks.add(newTask({ queue: 'bulk' }));
    assert.equal(await tasks.claim('default', 1000), null);
    const leased = await tasks.claim('bulk', 30_000);
    assert.equal(leased?.queue, 'bulk');
    assert.deepEqual(tasks.claims, [
      { queue: 'default', leaseMs: 1000 },
      { queue: 'bulk', leaseMs: 30_000 },
    ]);
    // Only the claim that handed a task out is a lease.
    assert.deepEqual(tasks.leases, [leased]);
  }
  // Without a list every name is served; without timing every name has none of its own.
  const plain = new PlainTaskQueue();
  assert.equal(plain.servesQueue('anything'), true);
  assert.deepEqual(plain.getTiming('default'), {});
});

test('clockLocks expires locks, lets them be taken over, and checks owners', async () => {
  let now = 0;
  const locks = clockLocks(() => now);
  assert.equal(await locks.acquire('k', 'A', 10), true);
  // A live lock excludes everyone, its own owner included.
  assert.equal(await locks.acquire('k', 'A', 10), false);
  assert.equal(await locks.acquire('k', 'B', 10), false);
  assert.equal(await locks.extend('k', 'B', 10), false);

  now = 10;
  assert.equal(await locks.extend('k', 'A', 10), false);
  assert.equal(await locks.acquire('k', 'B', 10), true);
  assert.equal(await locks.release('k', 'A'), false);
  assert.deepEqual(locks.entry('k'), { owner: 'B', expiresAt: 20 });

  now = 15;
  assert.equal(await locks.extend('k', 'B', 10), true);
  assert.deepEqual(locks.entry('k'), { owner: 'B', expiresAt: 25 });
  assert.equal(await locks.release('k', 'B'), true);
  assert.equal(locks.entry('k'), undefined);
});

test('clockLocks: an expired lock can be released by its owner until someone takes it over', async () => {
  let now = 0;
  const locks = clockLocks(() => now);
  assert.equal(await locks.acquire('k', 'A', 10), true);
  now = 50;
  assert.equal(await locks.release('k', 'A'), true);
  assert.equal(locks.entry('k'), undefined);
});
