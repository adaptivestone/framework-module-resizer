  // The queue this Resizer's tasks go to: a name from `queues` below; false disables background tasks.
  queue: 'default',

  // process-wide sections, read only from this file (every Resizer and the worker use them)

  // Every queue, by name, with its own timing (leaseMs, maxAttempts, …; the rest default). The
  // 'database' driver keeps tasks in the scaffolded ResizeTask model. Create its indexes (the
  // gate index among them) through your migration process; the module never creates them.
  queues: { default: { driver: 'database' } },
  // or { driver: 'sqs', queueUrl: '…' } (npm i @aws-sdk/client-sqs), one SQS queue per name;
  // beside SQS, the framework Lock model holds a gate lock per Resizer, media, pipeline and queue.
  // A queue may use another backend than its neighbours, for example
  //   bulk: { driver: 'sqs', queueUrl: '…' } beside the database `default`
  // (needs @aws-sdk/client-sqs; without it `bulk` is not served in that process). One worker can
  // consume several queues: npm run cli ResizeWorker -- --queue=default --queue=bulk
  // The coordination defaults (see README "Coordination"):
  // coordination: { gateTtlMs: 600_000, cooldownMs: 600_000 },
  // enabled: true lets `npm run cli ResizeWorker` run; start it as its own process.
  worker: { ...defaultWorkerOptions, enabled: false },
