// Compiled by `npm run types:check:src` (`tsconfig.type-pins.json`, strict, which the minimum-peers
// CI job runs) and by `npm run types:check` (`tsconfig.tests.json`), never run. It pins the promise
// that every call that takes a `media` (the five Resizer calls, isCatalogCovered and hasOriginal)
// accepts a loaded Mongoose document, hydrated or lean, of a schema that spreads
// resizeMediaSchemaFragment, with no cast, and still takes a MediaLike. It also pins that
// `uploadOriginal`'s `accept` and each of its keys admit `null` under strict null checks.
import { model, Schema } from 'mongoose';
import { resizeMediaSchemaFragment } from '../drivers/mongo/mediaFragment.ts';
import { hasOriginal, isCatalogCovered } from '../images.ts';
import type { Resizer } from '../resizer.ts';
import type { MediaLike } from '../types.d.ts';

const File = model(
  'TypePinFile',
  new Schema(
    { name: String, ...resizeMediaSchemaFragment },
    { minimize: false },
  ),
);

export async function mediaInputPins(resizer: Resizer): Promise<void> {
  const sizes = [{ width: 300 }];
  const hydrated = await File.findById('x').orFail();
  const lean = await File.findById('x').lean().orFail();
  const legacy: MediaLike = { id: 'm1' };
  for (const media of [hydrated, lean, legacy]) {
    await resizer.resolve({ media, sizes });
    await resizer.prewarm({ media, sizes });
    await resizer.generate({ media, sizes });
    await resizer.invalidate({ media });
    await resizer.deleteMedia({ media });
    isCatalogCovered(media, sizes, ['webp']);
    hasOriginal(media);
  }
  // The documented delete: the document findOneAndDelete() returns.
  const deleted = await File.findOneAndDelete({ _id: 'x' });
  if (deleted) {
    await resizer.deleteMedia({ media: deleted });
  }
  // @ts-expect-error a media is an object
  await resizer.resolve({ media: 'm1', sizes });
  await resizer.uploadOriginal({
    body: Buffer.alloc(0),
    visibility: 'private',
    accept: { formats: null, maxBytes: null, minWidth: null, minHeight: null },
  });
  await resizer.uploadOriginal({
    body: Buffer.alloc(0),
    visibility: 'private',
    accept: null,
  });
}
