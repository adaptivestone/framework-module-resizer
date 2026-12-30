// Regression tests for claims whose replies arrive after much of the lease has elapsed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Consumer } from './consumer.ts';
import type { ClaimedTask, NewTask } from './contracts/taskQueue.ts';
import { MemoryTaskQueue } from './testHelpers/fakes.ts';
import { fillTiming } from './timing.ts';

const timing = fillTiming({
  leaseMs: 300,
  idlePollMs: 5,
  taskTimeoutMs: 3000,
  operationTimeoutMs: 2000,
  retryBackoffMs: { base: 5, max: 20 },
  maxAttempts: 3,
});
const task: NewTask = {
  resizer: 'default',
  queue: 'default',
  mediaId: 'm1',
  pipeline: 'default',
  previews: [
    {
      profile: 'thumb',
      sizeKey: '@thumb',
      format: 'webp',
      recipe: 'r',
      sourceRevision: 's',
      generation: '0:0',
    },
  ],
};
const logger = { info() {}, warn() {}, error() {} };

test('a delayed claim superseded by another delivery never starts its handler', {
  timeout: 15_000,
}, async () => {
  const tasks = new MemoryTaskQueue();
  await tasks.add(task);
  const stop = new AbortController();
  const claim = tasks.claim.bind(tasks);
  let calls = 0;
  let replacement: ClaimedTask | null = null;
  let started = false;
  const events: string[] = [];
  tasks.claim = async (...args: Parameters<typeof claim>) => {
    if (calls++ > 0) {
      stop.abort();
      return null;
    }
    const first = await claim(...args);
    await delay(timing.leaseMs + 50);
    replacement = await claim('default', 5000);
    return first;
  };
  const guard = setTimeout(() => stop.abort(), 12_000);
  try {
    await new Consumer({
      tasks,
      timing,
      logger,
      async handle() {
        started = true;
        stop.abort();
      },
      events(event) {
        events.push(event);
      },
    }).run('default', stop.signal);
    assert.equal((replacement as ClaimedTask | null)?.attempts, 2);
    assert.equal(started, false);
    assert.deepEqual(events, []);
    assert.equal(tasks.rows[0].status, 'processing');
  } finally {
    clearTimeout(guard);
  }
});

test('a long poll that acquires a fresh lease can run after a confirmed renewal', {
  timeout: 15_000,
}, async () => {
  const tasks = new MemoryTaskQueue();
  await tasks.add(task);
  const stop = new AbortController();
  const claim = tasks.claim.bind(tasks);
  const renew = tasks.renew.bind(tasks);
  let renewals = 0;
  let started = false;
  tasks.claim = async (...args: Parameters<typeof claim>) => {
    // The wait precedes acquisition, as with a broker long poll.
    await delay(timing.leaseMs + 50);
    return claim(...args);
  };
  tasks.renew = async (...args: Parameters<typeof renew>) => {
    renewals++;
    return renew(...args);
  };
  const guard = setTimeout(() => stop.abort(), 12_000);
  try {
    await new Consumer({
      tasks,
      timing,
      logger,
      async handle() {
        started = true;
        stop.abort();
      },
    }).run('default', stop.signal);
    assert.equal(started, true);
    assert.equal(renewals, 1);
    assert.equal(tasks.rows[0].status, 'completed');
  } finally {
    clearTimeout(guard);
  }
});

test('an unconfirmed slow renewal does not start work', {
  timeout: 15_000,
}, async () => {
  const tasks = new MemoryTaskQueue();
  await tasks.add(task);
  const stop = new AbortController();
  const claim = tasks.claim.bind(tasks);
  let calls = 0;
  let started = false;
  let renewals = 0;
  const { promise: renewalDone, resolve } = Promise.withResolvers<void>();
  tasks.claim = async (...args: Parameters<typeof claim>) => {
    if (calls++ > 0) {
      stop.abort();
      return null;
    }
    const first = await claim(...args);
    await delay(timing.leaseMs + 50);
    return first;
  };
  tasks.renew = async () => {
    renewals++;
    // A driver can ignore cancellation and answer after the lease budget.
    await delay(timing.leaseMs + 50);
    resolve();
    return true;
  };
  const guard = setTimeout(() => stop.abort(), 12_000);
  try {
    await new Consumer({
      tasks,
      timing,
      logger,
      async handle() {
        started = true;
        stop.abort();
      },
    }).run('default', stop.signal);
    await renewalDone;
    assert.equal(renewals, 1);
    assert.equal(started, false);
    assert.equal(tasks.rows[0].status, 'processing');
  } finally {
    clearTimeout(guard);
  }
});
