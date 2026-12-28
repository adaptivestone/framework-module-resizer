import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { Raster } from './contracts/decoder.ts';
import type { Pipeline } from './contracts/pipeline.ts';
import { ResizeConfigError } from './errors.ts';
import { PipelineRegistry } from './pipelines.ts';
import { profileWorld } from './testHelpers/profileWorld.ts';

test('a seeded pipeline is returned as an immutable snapshot', () => {
  const photo: Pipeline = { beforeSteps: [] };
  const pipelines = new PipelineRegistry({ photo });
  assert.notEqual(pipelines.get('photo'), photo);
  assert.deepEqual(pipelines.get('photo'), photo);
  assert.ok(Object.isFrozen(pipelines.get('photo')));
  assert.ok(Object.isFrozen(pipelines.get('photo').beforeSteps));
});

test('an unknown name returns one frozen empty pipeline', () => {
  const pipelines = new PipelineRegistry();
  const empty = pipelines.get('a');
  assert.deepEqual(empty, {});
  assert.equal(Object.isFrozen(empty), true);
  assert.equal(pipelines.get('a'), pipelines.get('b'));
});

test("has() is true for 'default' and seeded names only", () => {
  const pipelines = new PipelineRegistry({ photo: { steps: [] } });
  assert.equal(pipelines.has('default'), true);
  assert.equal(pipelines.has('photo'), true);
  assert.equal(pipelines.has('video'), false);
  assert.equal(new PipelineRegistry().has('default'), true);
});

// A non-boolean serveStale would fail open (`!== false` serves stale rows), so it is refused.
for (const bad of ['false', 0, null] as const) {
  test(`serveStale: ${JSON.stringify(bad)} throws RESIZE_CONFIG_INVALID naming the pipeline`, () => {
    assert.throws(
      () =>
        new PipelineRegistry({
          blurred: { serveStale: bad as unknown as boolean },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeConfigError);
        assert.equal(err.code, 'RESIZE_CONFIG_INVALID');
        assert.match(err.message, /'blurred'/);
        assert.match(err.message, /`serveStale` must be a boolean/);
        return true;
      },
    );
  });
}

test('serveStale true, false or absent constructs', () => {
  const pipelines = new PipelineRegistry({
    shown: { serveStale: true },
    hidden: { serveStale: false },
    plain: {},
    unset: { serveStale: undefined },
  });
  assert.equal(pipelines.get('hidden').serveStale, false);
  assert.equal(pipelines.has('plain'), true);
});

test('pipeline arrays and versions remain snapshots after host definitions change', () => {
  const first = (r: Raster) => r;
  const definition: Pipeline = {
    version: 'v1',
    beforeSteps: [first],
    steps: [first],
  };
  const registry = new PipelineRegistry({ photo: definition });
  definition.version = 'v2';
  definition.beforeSteps?.push(first);
  definition.steps?.splice(0, 1);
  const snapshot = registry.get('photo');
  assert.equal(snapshot.version, 'v1');
  assert.deepEqual(snapshot.beforeSteps, [first]);
  assert.deepEqual(snapshot.steps, [first]);
  assert.ok(Object.isFrozen(snapshot.steps));
});

test('pipeline snapshots inherited getters once and allows class state', () => {
  const first = (r: Raster) => r;
  const reads = { version: 0, serveStale: 0, steps: 0, beforeSteps: 0 };
  class Preset implements Pipeline {
    release = 'v1';
    readonly transforms = [first];
    get version() {
      reads.version++;
      return this.release;
    }
    get serveStale() {
      reads.serveStale++;
      return false;
    }
    get steps() {
      reads.steps++;
      return this.transforms;
    }
    get beforeSteps() {
      reads.beforeSteps++;
      return this.transforms;
    }
  }
  const preset = new Preset();
  const snapshot = new PipelineRegistry({ private: preset }).get('private');
  preset.release = 'v2';
  preset.transforms.length = 0;
  assert.deepEqual(reads, {
    version: 1,
    serveStale: 1,
    steps: 1,
    beforeSteps: 1,
  });
  assert.deepEqual(snapshot, {
    version: 'v1',
    serveStale: false,
    steps: [first],
    beforeSteps: [first],
  });
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.steps));
  assert.ok(Object.isFrozen(snapshot.beforeSteps));
});

test('plain pipeline getters are read once and the snapshot is validated', () => {
  let reads = 0;
  const step = (r: Raster) => r;
  const pipeline: Pipeline = {
    get version() {
      return ++reads === 1 ? 'v1' : 'v2';
    },
    get steps() {
      return [step];
    },
  };
  const snapshot = new PipelineRegistry({ photo: pipeline }).get('photo');
  assert.equal(reads, 1);
  assert.equal(snapshot.version, 'v1');
  assert.deepEqual(snapshot.steps, [step]);
});

test('class pipeline getters govern cached previews and regeneration', async () => {
  const body = await sharp({
    create: { width: 24, height: 18, channels: 3, background: 'orange' },
  })
    .png()
    .toBuffer();
  class Preset implements Pipeline {
    release: string;
    steps: NonNullable<Pipeline['steps']>;
    constructor(release: string, step: NonNullable<Pipeline['steps']>[number]) {
      this.release = release;
      this.steps = [step];
    }
    get version() {
      return this.release;
    }
    get serveStale() {
      return false;
    }
  }
  const world = await profileWorld({
    body,
    profiles: {
      preview: {
        mode: 'inside',
        width: 32,
        formats: ['webp'],
        stale: 'same-source-and-pipeline',
      },
    },
    pipelines: { default: new Preset('v1', (r) => r) },
  });
  assert.equal((await world.images.ensure('m', 'preview')).ready, true);
  const quality = await world.build({
    config: { encode: { formats: { webp: { quality: 60 } } } },
    pipelines: { default: new Preset('v1', (r) => r) },
  });
  assert.equal(quality.read(world.doc, 'preview')[0].status, 'missing');
  let ran = 0;
  const changed = await world.build({
    pipelines: {
      default: new Preset('v2', (r) => {
        ran++;
        return r;
      }),
    },
  });
  assert.equal(changed.read(world.doc, 'preview')[0].status, 'missing');
  assert.equal((await changed.ensure('m', 'preview')).ready, true);
  assert.equal(ran, 1);
});

test('plain pipelines reject unknown options, including misspelled steps', () => {
  for (const key of ['beforeStep', 'step', 'serveStalee', 'versoin']) {
    const input = { [key]: [] } as unknown as Pipeline;
    assert.throws(
      () => new PipelineRegistry({ private: input }),
      (err: unknown) => {
        assert.ok(err instanceof ResizeConfigError);
        assert.equal(err.code, 'RESIZE_CONFIG_INVALID');
        assert.ok(err.message.includes(`unknown option '${key}'`));
        return true;
      },
    );
  }
  const withoutPrototype = Object.assign(Object.create(null), {
    beforeStep: [],
  });
  assert.throws(
    () => new PipelineRegistry({ private: withoutPrototype }),
    /unknown option 'beforeStep'/,
  );
});

test('malformed JavaScript step arrays fail during pipeline construction', () => {
  for (const key of ['steps', 'beforeSteps']) {
    for (const value of [null, 'redact', [null], [1]]) {
      const input = { [key]: value } as unknown as Pipeline;
      assert.throws(() => new PipelineRegistry({ private: input }), {
        code: 'RESIZE_CONFIG_INVALID',
      });
    }
  }
});

test('JavaScript callers cannot silently retain the removed variantSteps option', async () => {
  for (const removed of [undefined, [], [(r: Raster) => r]]) {
    for (const steps of [undefined, [(r: Raster) => r]]) {
      const input = { variantSteps: removed, steps } as unknown as Pipeline;
      assert.throws(
        () => new PipelineRegistry({ private: input }),
        /variantSteps.*removed.*steps/,
      );
      await assert.rejects(profileWorld({ pipelines: { default: input } }), {
        code: 'RESIZE_CONFIG_INVALID',
      });
    }
  }
  const inherited = Object.create({ variantSteps: [] }) as Pipeline;
  assert.throws(
    () => new PipelineRegistry({ inherited }),
    /variantSteps.*removed/,
  );
});
