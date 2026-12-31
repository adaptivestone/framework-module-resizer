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

const ANMF = Buffer.from('ANMF').readUInt32LE();

/** The number of frames in an animated WebP, from its chunk headers; 0 for any other file. */
export function webpFrames(body: Buffer): number {
  let frames = 0;
  if (body.toString('latin1', 8, 12) === 'WEBP') {
    for (let at = 12; at + 8 <= body.length; ) {
      const isFrame = body.readUInt32LE(at) === ANMF;
      if (isFrame) {
        frames++;
      }
      // Into a frame, not over it: libwebp finds more frames inside a frame that names a wrong size.
      const size = isFrame ? 16 : body.readUInt32LE(at + 4);
      at += 8 + size + (size % 2);
    }
  }
  return frames;
}

/**
 * True for any bytes that Sharp could read as an SVG: markup (a `<` after a byte order mark and white
 * space), or gzip, which it unpacks. Many such files are no SVG, and no raster image is one of them.
 */
export function maybeSvg(body: Buffer): boolean {
  if (body[0] === 0x1f && body[1] === 0x8b) {
    return true;
  }
  let at = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? 3 : 0;
  // Not over a zero, which no markup has: an AVIF can start with 00 00 00 3C, and 3C is "<".
  while (body[at] > 0 && body[at] <= 0x20) {
    at++;
  }
  return body[at] === 0x3c;
}
