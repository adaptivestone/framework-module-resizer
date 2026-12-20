import { ResizeError } from './errors.ts';

/** Bound I/O even when a custom driver ignores cancellation. A timed out mutation is ambiguous. */
export async function queueIo<T>(
  ms: number,
  call: (signal: AbortSignal) => T | PromiseLike<T>,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      const error = new ResizeError(
        'queue I/O deadline exceeded; mutation outcome is unknown',
        {
          code: 'RESIZE_QUEUE_TIMEOUT',
          retryable: true,
        },
      );
      controller.abort(error);
      reject(error);
    };
    timer = setTimeout(abort, ms);
    onAbort = abort;
    if (parent?.aborted) {
      abort();
    } else {
      parent?.addEventListener('abort', abort, { once: true });
    }
  });
  try {
    return await Promise.race([
      Promise.try(() => {
        controller.signal.throwIfAborted();
        return call(controller.signal);
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      parent?.removeEventListener('abort', onAbort);
    }
  }
}
