// The hook bus: host taps by hook name, run in registration order and awaited one by one. Taps are
// host code, so every tap is guarded: a throw is logged and never reaches the caller.
import type { HookName, HookSignatures, HookTaps } from './contracts/hooks.ts';
import { logNeverThrow } from './helpers/log.ts';
import type { ResizeLogger } from './types.d.ts';

export interface HookBusDeps {
  logger: ResizeLogger;
  taps?: HookTaps; // initial taps
}

export class HookBus {
  readonly #logger: ResizeLogger;
  readonly #taps = new Map<HookName, HookSignatures[HookName][]>();

  constructor(deps: HookBusDeps) {
    this.#logger = deps.logger;
    // A seeded value is one function, an array, or undefined. The array is copied, so a caller that
    // changes its own later cannot bypass add().
    for (const [name, fns] of Object.entries(deps.taps ?? {})) {
      const taps = [fns].flat().filter((fn) => fn != null);
      this.#taps.set(name as HookName, taps as HookSignatures[HookName][]);
    }
  }

  /** Add a tap after the seeded ones; `fn` is inferred from `name` via HookSignatures. */
  add<N extends HookName>(name: N, fn: HookSignatures[N]): void {
    const taps = this.#taps.get(name);
    if (taps) {
      taps.push(fn);
    } else {
      this.#taps.set(name, [fn]);
    }
  }

  /**
   * Fire an observer: await each registered tap in turn, error-isolated (log + continue). Return
   * values are ignored.
   */
  async runObservers<N extends HookName>(
    name: N,
    ...args: Parameters<HookSignatures[N]>
  ): Promise<void> {
    for (const fn of this.#taps.get(name) ?? []) {
      try {
        await (fn as (...values: typeof args) => unknown)(...args);
      } catch (e) {
        logNeverThrow(this.#logger, `resize hook ${name} failed`, e);
      }
    }
  }
}
