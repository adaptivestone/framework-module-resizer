import { runResizeWorker } from './worker.ts';

export default class ResizeWorker {
  static description =
    'Run the resize worker: lease resize tasks, generate + upload previews, complete/retry.';

  // Load + init models (the media model, ResizeTask, Lock) before run() — the worker needs them.
  static isShouldInitModels = true;

  // BaseCli calls this before initializing models. Keep the connection name short and stable;
  // the worker has no command-specific Mongo options that need to be part of the name.
  static getMongoConnectionName(
    _commandName: string,
    _args: Record<string, unknown>,
  ): string {
    return 'CLI: ResizeWorker';
  }

  // What BaseCli passes: `new Command(this.app, this.commands, parsedArgs.values)`. Stored to
  // mirror AbstractCommand's shape; the resize worker itself reaches the app via getApp().
  app: unknown;
  commands: unknown;
  args: unknown;

  constructor(app: unknown, commands: unknown, args: unknown) {
    this.app = app;
    this.commands = commands;
    this.args = args;
  }

  // BaseCli parses these with node:util parseArgs and passes the values as `args`.
  static get commandArguments() {
    return {
      queue: {
        type: 'string',
        multiple: true,
        description:
          "Queue to consume (default 'default'); repeat it to consume several queues in one worker. Tasks on other queues are left for their own workers.",
      },
    } as const;
  }

  async run(): Promise<boolean> {
    const { queue } =
      (this.args as { queue?: string | readonly string[] } | undefined) ?? {};
    // The parser gives a list (`--queue` may be repeated); a caller may still pass one name. One
    // name is passed as itself, as before; runWorker checks the names.
    const names = Array.isArray(queue) && queue.length === 1 ? queue[0] : queue;
    // false when this process consumes nothing: a CLI entry that forwards it exits 1.
    return await runResizeWorker(names === undefined ? {} : { queue: names });
  }
}
