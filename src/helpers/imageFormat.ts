/**
 * What Sharp writes with every frame (measured with 0.35): avif, jpeg and png stack the frames into
 * one tall image, and tiff writes them as pages, which no browser plays. Part of the recipe of these
 * formats: a change here makes their stored previews again.
 */
export const ANIMATED_FORMATS: readonly string[] = ['gif', 'webp'];

/** True when an ISO BMFF image declares an AVIF/AVIS compatible brand. */
export function isAvifBuffer(body: Buffer): boolean {
  if (body.length < 16 || body.toString('ascii', 4, 8) !== 'ftyp') {
    return false;
  }
  const brands = body.toString('ascii', 8, Math.min(body.length, 64));
  return brands.includes('avif') || brands.includes('avis');
}
