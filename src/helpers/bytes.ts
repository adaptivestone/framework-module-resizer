// What counts as the bytes of a stored object, in one place: a worker's source and an adopted object
// are read through the same driver, so they accept the same shapes.
import { types } from 'node:util';

/** `instanceof` accepts a proxied array. The native check also accepts arrays from another realm. */
export const isByteArray = (value: unknown): value is Uint8Array =>
  value instanceof Uint8Array || types.isUint8Array(value);

/** Workers and adoption also support storage drivers that return an ArrayBuffer. */
export const isBytes = (
  value: unknown,
): value is Uint8Array | ArrayBufferLike =>
  isByteArray(value) || types.isAnyArrayBuffer(value);

/** A Node Buffer of the bytes: a Buffer as it is, a Uint8Array copied, an ArrayBuffer as a view. */
export function asBuffer(bytes: Uint8Array | ArrayBufferLike): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes as Uint8Array);
}
