  // Create ResizeTask indexes through a migration before starting the worker.
  queues: { default: { driver: 'database' } },
  // Enable in the worker's environment, then run `npm run cli ResizeWorker`.
  worker: { enabled: false },
