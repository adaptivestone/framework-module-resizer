// The database parts of a FrameworkResizer, over the framework app's models: its media model, the
// framework's Lock model, and the ResizeTask model for the database queue. Every model is looked
// up on use, so building the parts reads nothing from the app.
import type { DatabaseParts } from '../contracts/drivers.ts';
import { MongoTaskQueue } from '../drivers/mongo/taskQueue.ts';
import type { FrameworkResizeConfig } from '../types.d.ts';
import { getApp } from './app.ts';
import { FrameworkLockStore } from './locks.ts';
import { FrameworkMediaStore } from './media.ts';

export function frameworkDatabase(
  configName: string, // the Resizer's config file, which names its media model
  config?: FrameworkResizeConfig, // the `config` option, read instead of the file
): DatabaseParts {
  return {
    media: new FrameworkMediaStore(
      config ? { config, configName } : { configName },
    ),
    locks: new FrameworkLockStore(),
    taskQueue: ({ queues, getTiming, logger }) =>
      new MongoTaskQueue({
        getModel: () => getApp().getModel('ResizeTask'),
        queues,
        getTiming,
        logger,
      }),
  };
}
