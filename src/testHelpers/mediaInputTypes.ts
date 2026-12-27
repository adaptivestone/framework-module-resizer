// Compiled by `npm run types:check:src` (`tsconfig.type-pins.json`, strict, which the minimum-peers
// CI job runs) and by `npm run types:check` (`tsconfig.tests.json`), never run. It pins the promise
// that every call that takes a `media` (the read and deletion APIs)
// accepts a loaded Mongoose document, hydrated or lean, of a schema that spreads
// resizeMediaSchemaFragment, with no cast, and still takes a MediaLike. It also pins that
// `uploadOriginal`'s `accept` and each of its keys admit `null` under strict null checks.
import { model, Schema } from 'mongoose';
import { resizeMediaSchemaFragment } from '../drivers/mongo/mediaFragment.ts';
import { hasOriginal } from '../images.ts';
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
  const profiles = ['card'];
  const hydrated = await File.findById('x').orFail();
  const lean = await File.findById('x').lean().orFail();
  const legacy: MediaLike = { id: 'm1' };
  for (const media of [hydrated, lean, legacy]) {
    resizer.read(media, profiles);
    await resizer.readAndQueue(media, profiles);
    await resizer.deleteMedia({ media });
    hasOriginal(media);
  }
  // The documented delete: the document findOneAndDelete() returns.
  const deleted = await File.findOneAndDelete({ _id: 'x' });
  if (deleted) {
    await resizer.deleteMedia({ media: deleted });
  }
  // @ts-expect-error a media is an object
  resizer.read('m1', profiles);
  await resizer.uploadOriginal({
    body: Buffer.alloc(0),
    visibility: 'private',
    accept: { formats: null, maxBytes: null, minWidth: null, minHeight: null },
  });
  const uploaded = await resizer.uploadOriginal({
    body: Buffer.alloc(0),
    visibility: 'private',
    accept: null,
  });
  const adopted = await resizer.adoptOriginal({
    storageRef: uploaded.storageRef,
  });
  for (const original of [uploaded, adopted]) {
    original.sourceRevision.toUpperCase();
    original.width.toFixed();
    original.height.toFixed();
  }
}
