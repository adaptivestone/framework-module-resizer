// Compiled by `npm run types:check:src` (`tsconfig.type-pins.json`, strict, which the minimum-peers
// CI job runs) and by `npm run types:check` (`tsconfig.tests.json`), never run. It pins the promise
// that every call taking a `media` accepts a loaded Mongoose document, hydrated or lean, of a schema
// that spreads resizeMediaSchemaFragment, with no cast, and still takes a MediaLike. It also pins
// that `uploadOriginal`'s `accept` keys admit `null` under strict null checks.
import { model, Schema } from 'mongoose';
import { resizeMediaSchemaFragment } from '../drivers/mongo/mediaFragment.ts';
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
  }
  // @ts-expect-error a media is an object
  await resizer.resolve({ media: 'm1', sizes });
  await resizer.uploadOriginal({
    body: Buffer.alloc(0),
    visibility: 'private',
    accept: { minWidth: null, formats: null },
  });
}
