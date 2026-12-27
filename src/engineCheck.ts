// Structural validation also accepts engines loaded from a different package copy.
import type { ImageEngine } from './contracts/engine.ts';
import { SharpEngine } from './engines/sharp.ts';
import { ResizeSetupError } from './errors.ts';

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string' && v !== '');

export function createEngine(given?: unknown): ImageEngine {
  // Only `undefined` means the default: `null` is not an engine.
  if (given === undefined) {
    return new SharpEngine();
  }
  const e = given as Partial<ImageEngine> | null;
  if (
    typeof e?.id !== 'string' ||
    e.id === '' ||
    !isStringList(e.formats) ||
    e.formats.length === 0 ||
    !isStringList(e.animatedFormats) ||
    typeof e.resize !== 'function' ||
    typeof e.encode !== 'function' ||
    (e.verify !== undefined && typeof e.verify !== 'function')
  ) {
    throw new ResizeSetupError(
      'resize: `engine` is not an image engine — it needs an `id`, a non-empty `formats` list, an `animatedFormats` list, and `resize` and `encode` functions; `verify`, when given, must be a function',
      { code: 'RESIZE_ENGINE_INVALID' },
    );
  }
  return e as ImageEngine;
}
