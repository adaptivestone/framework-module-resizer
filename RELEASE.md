# Releasing `@adaptivestone/framework-module-resize`

Releases are **manual** (same as the sibling repos — `@adaptivestone/framework` and
`@adaptivestone/framework-module-email` ship without a publish workflow). CI
(`.github/workflows/ci.yml`: the latest Node with the locked dependencies, plus a `min-versions`
job on the oldest supported Node major, at its newest 24.x release, with every peer at its
declared minimum) and the packaging smoke
(`.github/workflows/packaging.yml`) gate every push/PR; publishing is a human step run from a
clean `main`.

## 1. Pre-flight gates (all must be green)

Run from a clean working tree on `main`:

```bash
npm ci                 # reproducible install from the lockfile
npm outdated           # must print nothing: update the lockfile and the devDependency floors
                       # first, in their own commit, then run every gate below on it
node --run types:check # tsc: the shipped code, then the tests (tsconfig.tests.json)
node --run types:check:src
                       # shipped code + type pins (CI also runs it on the minimum peers)
node --run check       # biome
node --run build       # preBuild → tsc → postBuild (emits dist/)
npm test               # the full node:test suite, with the noAws.ts preload (see package.json)
npm run smoke          # builds, packs, installs into a throwaway consumer, verifies the
                       # published surface + the resize-scaffold bin end-to-end
```

`npm run smoke` is the release-critical one: it exercises the **published** artifact (the
`dist` the tarball ships), not the TS source the test suite runs against — the exports map, the
rewritten relative import paths, the optional-subpath loud-fail contract, and the bin.

### Links across the two repositories

`src/docLinks.test.ts` checks links between this repository's documents. Links to and from the guide
need a build of the docs site, on the branch to publish. Run it from the commit you will merge.
Publish the guide right after the merge, before `npm publish`. Before the merge, the guide's new links
into this repository's default branch find nothing there. After it, until the guide is published,
the README's and `AGENTS.md`'s links to the guide's new sections (in 0.4.0: `adopting`,
`serve-local-files`, `push-delivery`) land at the top of the page, since the published guide lacks
them.

```bash
cd <docs site checkout> && npm ci && npx --no -- docusaurus build
# the output must not hold "broken anchors"
cd <this repository> && node checkDocLinks.ts <docs site checkout>
# into the guide: N, into this module's docs: N, pinned to a tag (not checked): N, broken: 0
```

A link pinned to a tag reads that release's files, so the check counts it and skips it.

## 2. Version bump policy

Semver. Pre-1.0 (`0.x`), the minor is the breaking channel:

- `0.x.y` → `0.x.(y+1)` — fixes / additive, backward-compatible.
- `0.x.y` → `0.(x+1).0` — any breaking change to the public surface (the core exports, the
  driver subpaths, the config shape, the `ResizeTask` schema, or the scaffold output).
- Cut `1.0.0` once the public API is committed-to.

Bump with `npm version <patch|minor|major>` (updates `package.json` + creates the git tag — see
§4), or edit `version` by hand and tag manually.

**Prereleases.** A breaking minor may ship as release candidates first: `X.Y.0-rc.N`, starting
at `rc.1` (`npm version X.Y.0-rc.1 --no-git-tag-version`, then tag by hand, §4). Each rc is
published with the npm tag `next` (§3), so `latest` stays on the last stable release until the
final `X.Y.0`. All of a version's rcs stay under its one `# X.Y.0` heading of `CHANGELOG.md`,
and the final `X.Y.0` is a bump from the last rc with no new heading; at that bump the heading's
rc note becomes an "Upgrading from a release candidate" note.

0.3.0 shipped this way: `0.3.0-rc.1` held every host-facing shape, `0.3.0-rc.2` the
`beforeSteps` signature and the decoder port, `0.3.0-rc.3` additions only (`createResizer`, drivers
by name, routing between backends, a worker queue list, partial config files; no required host
change), `0.3.0-rc.4` metrics and the freshness check (additions, and outdated previews regenerate
on read; no required host change), and `0.3.0-rc.5` a cache header on S3 public objects (no host
change). The final `0.3.0` followed `0.3.0-rc.5` with no host-facing change.

> **Check `version` first.** Compare `version` with
> `npm view @adaptivestone/framework-module-resize versions --json` (every version, rcs
> included; `npm view … version` shows only `latest`). If `package.json` is already ahead, do not
> run `npm version` on top of it (that would skip a version); tag the release commit by hand.

**Update `CHANGELOG.md` in the same commit as the bump.** Newest version first, `# X.Y.Z`
heading, with `**Breaking changes**` / `**Changed behaviour**` / `**Features**` / `**Fixes**` /
`**Documentation**` / `**Internal**` groups — the format the sibling `framework-module-email`
uses. It ships in the tarball (`files`, since 0.4.0), so its links to the other shipped documents
are relative (`./UPGRADING.md`) and a host reads the version it installed. Write it for a host
developer deciding whether to upgrade: what breaks, what is new, and what they must change.

## 3. Publish

**Before the next publish:** read [§6](#6-deployment-checks). The checks 0.4.0 shipped
without are still open there.

This is a **scoped** package (`@adaptivestone/…`). npm defaults scoped packages to **restricted**
(private) access, so the **first** publish must opt into public access explicitly. Neither this
repo nor the sibling repos set `publishConfig.access` in `package.json` — the house convention is
to pass the flag on the first publish:

```bash
npm publish --access public   # FIRST publish only — makes the scoped package public
```

Subsequent publishes need no flag (access is sticky once set on the registry):

```bash
npm publish
```

A **prerelease** (`X.Y.Z-rc.N`) is published with the `next` dist-tag, so `latest` stays on the
last stable release and a plain `npm i @adaptivestone/framework-module-resize` never picks it up
(hosts opt in with `@next`):

```bash
npm publish --tag next
npm dist-tag ls @adaptivestone/framework-module-resize   # latest = last stable, next = the rc
```

The final release is a plain `npm publish` (it moves `latest`). Leaving `next` on the last rc is
harmless; point it at the final release with `npm dist-tag add
@adaptivestone/framework-module-resize@X.Y.Z next` if you want `@next` to stay the newest.

`prepublishOnly` runs `npm run build` automatically, so `dist/` is always rebuilt from source at
publish time. Check `npm pack --dry-run` for `dist/`, the package manifest, README,
license, agent guide, upgrade notes, changelog and the 0.6 guides under `docs/`.

> If the org later decides to standardize access in-manifest, add `"publishConfig": { "access":
> "public" }` to `package.json` and drop the flag. As of this release the siblings rely on the
> flag, so this module mirrors that.

## 4. Git tag convention

Tag the release commit `vX.Y.Z`, and a release candidate `vX.Y.Z-rc.N` (e.g. `v0.3.0-rc.1`).

> **Note:** the sibling repos tag **without** the `v` prefix (`framework` uses `5.3.1`,
> `framework-module-email` uses `2.0.0`). This repo's older tags are mixed: `v0.1.0` has the
> prefix, `0.2.0` does not, and 0.2.1 has no tag at all (`git tag` lists them). From `v0.3.0` on
> it uses the `v` prefix, npm's default.

```bash
git tag v0.1.0
git push origin main --tags
```

`npm version <…>` creates this tag for you (prefix `v` is npm's default).

**If the tag already exists** (e.g. it was cut before the release commit landed), do NOT publish
against it — move it, so the tag and the published tarball describe the same code:

```bash
git tag -f vX.Y.Z            # repoint at the release commit
git push --force origin vX.Y.Z
```

Then **publish a GitHub Release** for the tag, as both sibling repos do for every version — paste
the matching `CHANGELOG.md` section as the body:

```bash
# `1d;$d` drops the `# X.Y.Z` heading and the next version's heading — the body starts at the
# pointer to UPGRADING.md when the section has one, then **Breaking changes**, matching how the
# sibling repos' release bodies read. The last sed points the relative links (`./UPGRADING.md`),
# which a release page cannot follow, at the tag's files.
gh release create vX.Y.Z --title "X.Y.Z" \
  --notes-file <(sed -n '/^# X.Y.Z$/,/^# /p' CHANGELOG.md | sed '1d;$d' \
    | sed 's#](\./#](https://github.com/adaptivestone/framework-module-resizer/blob/vX.Y.Z/#g')
```

For a release candidate, mark the GitHub Release as a prerelease and take the body from the
`# X.Y.0` section it belongs to (rcs have no heading of their own):

```bash
gh release create vX.Y.0-rc.N --prerelease --title "X.Y.0-rc.N" \
  --notes-file <(sed -n '/^# X.Y.0$/,/^# /p' CHANGELOG.md | sed '1d;$d' \
    | sed 's#](\./#](https://github.com/adaptivestone/framework-module-resizer/blob/vX.Y.0-rc.N/#g')
```

## 5. Manual post-publish verification — try in a real host backend

Use fresh test media and an isolated database and storage prefix. Test the published
version in a host with the API and worker running the same profile catalog.

- [ ] Install the version under test. For a new host run `npx --no -- resize-scaffold`,
      configure storage, media and queues, spread `resizeMediaSchemaFragment` and create the
      task indexes via a migration. Run `npm run gen`, the host type check and `npx --no -- resize-scaffold --check`.
- [ ] Follow [UPGRADING.md](./UPGRADING.md) for the installed version. From 0.7, migrate the imports, flat profiles and result reports first. From 0.6.1, drain
      affected one-sided tasks before changing their profiles. Compare existing two-sided
      previews before and after deployment. Unchanged recipes should still read as ready.
- [ ] Call `await resizer.verify()` at boot. Save a private upload, call
      `await resizer.readAndQueue(file, 'card')` and check both the snapshot and the receipt.
      Run `npm run cli ResizeWorker`. Reload the document and confirm that
      `resizer.read(current, 'card')` returns ready URLs with actual dimensions.
- [ ] Check both portrait and panoramic inputs in a `cover` card and an `inside` full view.
      Verify the public DTO still selects the correct 1x and 2x assets, including masked photos.
- [ ] Stop a worker during a task and check recovery on the next worker. Invalidate the pipeline
      during a render and confirm that the old attempt cannot publish a row.
- [ ] Use `await resizer.ensure(id, 'card')` in a host scaffolded with
      `--inline`. Check `report.ready` and look for `created` and then `alreadyReady` in `report.results`. Repeat with `mode: 'queue'` on a
      queued host, checking the result for every profile and format.
- [ ] Replace a preview, confirm the previous URL works throughout retention, run `drainCleanup`
      after the deadline and check that only retired objects disappear. Test `revoke` separately.

## 6. Deployment checks

Nothing below can run in CI or in a build. Each was left out of the build, not skipped silently.

0.4.0 was published on 2026-11-14, after the count on real originals. **Real S3** was skipped by the
owner's choice, so `adoptOriginal` and the key rule have run only against local emulators (below):
a failure on real S3 is a 0.4.x fix. The open items below carry to the next release.

On 2026-11-29 the 0.5.0 tarball, packed from `main` @ 0fc031e, passed the 0.4.0 scenarios and the
new ones (cleanup on replace, `deleteMedia()`, `cacheControl`, a delete refused by a bucket policy)
against moto and SeaweedFS. Real S3 is checked by the owner on the first deployment, as for 0.4.0.

- [ ] **Real S3:** one adopted object, including a key with a space, through `adoptOriginal` and a
      worker. Not run for 0.4.0; the owner checks it on the first deployment. On 2026-11-14 the
      published 0.4.0 passed it against two local emulators, moto and SeaweedFS (MinIO's images
      can no longer be pulled). It passed with keys holding a space, `+`, `%` and non-ASCII
      letters, through a worker, inline `ensure`, signed URLs and seven documented refusals.
      An emulator cannot show what real AWS adds:
      - virtual-hosted URLs;
      - IAM, where a missing key reads as `AccessDenied` without `s3:ListBucket`, so
        `adoptOriginal` gives `RESIZE_ORIGINAL_DOWNLOAD_FAILED`, not `RESIZE_STORAGE_NOT_FOUND`;
      - Block Public Access refusing the public bucket's policy;
      - throttling and latency.
- [ ] **Real S3 cleanup** with a due retired preview. With `s3:DeleteObject` on `bucketPublic`,
      `drainCleanup` deletes the object. Without delete permission the ref appears in `failed`
      and stays in the cleanup list for a retry.
- [ ] **Real S3 `deleteMedia()` (0.5.0):** `originals: 'delete'` deletes the original from
      `bucketPrivate`.
- [ ] **`cacheControl` through the CDN (0.5.0):** the header the CDN in front of `bucketPublic`
      serves, with the default and with a value of the host's.
- [ ] **A versioned bucket (0.5.0),** if the host uses one: a delete adds a delete marker, and the
      old version stays until a lifecycle rule expires noncurrent versions.
- [ ] **Real SQS:** a queued task through a worker, a task queued just after an idle worker got
      `SIGTERM`, and the time of the first request from a deployed container (`enqueueTimeoutMs` is
      250 ms).
- [x] **A count on real originals:** done for 0.4.0, on 540 photos from one folder (464 JPEG,
      76 PNG). Refused: `'none'` 0, `'truncated'` 1, `'error'` 1, `'warning'` 1, the same cut JPEG
      each time, which 0.3.0 rendered. No PNG was refused, so none had a bad IDAT checksum. The
      default stays `'error'`: `'warning'` refused no more here, but the design measured it refusing
      JPEGs that render the same pixels as at `'none'`. A stricter default now needs a breaking
      0.5.0, so count a larger, mixed sample (several cameras and apps) before proposing one.
- [ ] **A frontend** handling the empty-`sizes` window, which needs a frontend.
- [x] **The npm name `resize-scaffold`:** claimed on 2026-11-14 by the module's npm owner, with a
      placeholder (`resize-scaffold@1.0.0`) whose command only prints which package to install and
      exits with an error. The docs say `npx --no -- resize-scaffold`, which never installs or runs
      it: with this package missing, npx only looks the name up in the registry and stops with an
      error. A host that leaves out `--no` now gets the placeholder's message, not someone else's
      code. Its three files are not in this repository: `npm pack resize-scaffold` fetches them, and
      a change is a new version published from the same npm account.
- [x] **The npm page,** after `npm publish`: npmjs.com shows the README up to 64 KiB. For 0.4.0 it
      shows the whole `## Config reference`, which ends at byte 62,888 of 65,536. About 2.6 KiB more
      text above its end pushes its tail off the page, so check again whenever the README grows
      before that point.

## Notes

- **No publish workflow on purpose.** Both sibling repos release manually; a tagged-release
  Action can be added later if the team wants it, but it is not part of the house convention today.
- CI caches the `mongod` binary (`~/.cache/mongodb-binaries`) so the mongodb-memory-server
  download doesn't repeat every run; `sharp` needs no handling (prebuilt `@img/sharp-linux-*`
  via `npm ci`).
