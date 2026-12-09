# @cdktn/bundler-dereference

Asset bundler for [CDK Terrain](https://github.com/open-constructs/cdk-terrain)
that replaces symlinks with the contents of their targets. Requires cdktn
0.25.1 or later.

cdktn core never follows symlinks. It recreates them when it hashes, copies and
zips an asset. That is right for a link that resolves inside the asset, but a
link that points outside it can't ship portably. A `DIRECTORY` asset keeps it
pointing at its absolute location on the build machine. An `ARCHIVE` asset
rejects it under `canonicalAssetHashes`, and core's error points you to a
bundler that dereferences the link. Without the flag, the link is zipped as
written and dangles once extracted. Monorepos often symlink shared packages
into a function directory (`functions/api/shared -> ../../packages/shared`),
and a zip deployed to Lambda, Cloud Functions or Azure Functions needs the
*contents*. `DereferenceBundler` copies the source into the bundler output and
materializes those targets.

## Usage

> [!IMPORTANT]
> Use `DereferenceBundler` with `assetHashType: AssetHashType.OUTPUT`.
>
> Under `OUTPUT` hashing, core builds the asset eagerly and hashes the tree the
> bundler actually produced, so editing a file behind an external link changes
> the asset hash. Core does that hashing itself, from the output on disk, so
> the asset's identity doesn't rely on anything the bundler reports. Under the
> default `SOURCE` hashing, core hashes the source tree, where an external link
> counts only as its target path. A change behind the link would then leave
> the hash unchanged while the staged artifact changed, which gives a stale
> deploy. A bundler can't yet require `OUTPUT` hashing (an open gap in core),
> so this package can't reject `SOURCE` for you.

```ts
import { AssetHashType, AssetType, TerraformAsset } from "cdktn";
import { DereferenceBundler, SymlinkFollow } from "@cdktn/bundler-dereference";

const code = new TerraformAsset(this, "code", {
  path: "./functions/api",
  type: AssetType.ARCHIVE,
  assetHashType: AssetHashType.OUTPUT,
  bundler: new DereferenceBundler({ follow: SymlinkFollow.EXTERNAL }),
});
```

Enable the `canonicalAssetHashes` feature flag. It makes hashes independent of
the checkout location and of link text (an absolute and a relative link to the
same in-root target hash the same). It also makes core reject an escaping link
in an `ARCHIVE` built without this bundler, instead of zipping a link that
dangles. On Windows without Developer Mode the flag is required for a stable
hash (see [Windows](#windows)).

## Excluding files

The asset's own `exclude` / `ignoreStrategy` works as usual: core applies it to
the source before the bundler runs. That also holds for a link inside
dereferenced content that leads back into the asset: the bundler resolves it
against core's filtered copy (via `BundleOptions.originalSource`), so excluded
files stay out, and a link back to an excluded target is an error. Core only
sees what is inside the asset root, though. Content reached through an external link is never filtered by
core. To filter it, for example a linked workspace package's own
`node_modules`, give the bundler an `ignoreStrategy`:

```ts
import { ExcludeIgnoreStrategy } from "cdktn";

new TerraformAsset(this, "code", {
  path: "./functions/api",
  type: AssetType.ARCHIVE,
  assetHashType: AssetHashType.OUTPUT,
  exclude: ["*.test.js"],
  bundler: new DereferenceBundler({
    ignoreStrategy: new ExcludeIgnoreStrategy(["shared/node_modules"]),
  }),
});
```

The bundler's `ignoreStrategy` matches paths relative to the **output**, that
is, at the link's location. Content brought in through
`shared -> ../shared` is matched as `shared/node_modules/...`, not by its real
location. A link is first queried as a link (`isDirectory: false`, like core's
walkers), and an excluded link is skipped before it is resolved. When a link is
about to be dereferenced into a directory, it is queried again with
`isDirectory: true`. A directory-only pattern such as `node_modules/` therefore
matches a linked `node_modules`. A strategy that sets
`pruneExcludedDirectories: false` (negation patterns) is honoured as in core.

## Behavior

`follow` selects which links are replaced:

- **`SymlinkFollow.EXTERNAL`** (default): a link whose resolved target lies
  outside the source root is replaced by its target: a copy of the file, or the
  directory copied recursively. A link that resolves inside the root stays a
  link:
  - A relative link written in the source is kept exactly as written, unless
    it climbs above the root on its way (`../app/lib` written in `app/`).
    That text can't resolve in the output, so it is rewritten to `lib`, as
    core does.
  - An absolute link is rewritten to a relative one, so it still resolves in
    the output. (Core hands an unfiltered source to the bundler as is, absolute
    links included.)
  - A link inside dereferenced content that points back into the source is
    rewritten relative to its new location.
- **`SymlinkFollow.ALWAYS`**: every link is replaced, and the output contains no
  symlinks.

Other rules:

- **Dangling links are errors.** The message names the link and its target.
  To ship without the link, exclude it with `ignoreStrategy`. Excluded entries
  are skipped before they are resolved. A link whose target is removed by the
  asset's own `exclude` dangles in the filtered input core hands the bundler,
  and fails the same way.
- **A kept link whose target is not in the output is an error.** Under
  `EXTERNAL`, if `ignoreStrategy` excludes the target of an internal link (or
  the target is a socket or FIFO, which is never copied), the bundler throws.
  The error names the link and the target, and lists the fixes: exclude the
  link too, stop excluding the target, or use `ALWAYS`. A link to a directory
  whose contents are only partly excluded is fine.
- **Cycles are errors.** The bundler tracks the chain of real directories it is
  descending. Following a link back into a directory on that chain throws an
  error that names the chain, for example
  `symlink cycle at "a/link": it leads back to "." (...). Chain: . => a => a/link -> ../`.
  A loop made only of links (`a -> b`, `b -> a`) is reported the same way.
- Regular files keep their permission bits, including files reached through a
  link. On macOS a kept link also keeps its own mode.
- Sockets, FIFOs and devices are skipped, as in core's own copy.
- A file source (`AssetType.FILE`) is resolved and copied through as a
  `BundleResult.file`.

### Windows

A link kept under `EXTERNAL` is created with an explicit type taken from its
target, as core does. Without that type, Windows would guess from a target the
sorted walk may not have copied yet. Creating a symlink on Windows needs
Developer Mode or an elevated shell. Without either:

- a directory link falls back to a junction, which needs no privilege. That
  covers pnpm and npm-workspaces trees, whose links are all directory links.
  Core's canonical hash and its archive record the junction as a relative
  link again.
  **Enable `canonicalAssetHashes` there.** A junction stores an absolute
  target, which points into core's temporary build directory, a new one on
  every synth. The legacy hash records that raw text, so without the flag the
  asset hash changes on every synth and the asset redeploys each time.
- a file link can't fall back, because junctions only represent directories.
  The bundler throws an error that names the two ways out: enable Developer
  Mode, or use `SymlinkFollow.ALWAYS`, which copies every target and creates
  no links.

### Hash stability for trees without external links

When the source has no external links, the bundler output is the tree core
would have staged. The `OUTPUT` hash then equals the hash the same asset gets
without a bundler, for `DIRECTORY` and `ARCHIVE`, with `canonicalAssetHashes`
on or off. The exceptions are without `canonicalAssetHashes` and come from
links whose text the bundler has to rewrite: an absolute link that points
inside the source, or a relative one that climbs above the root on its way.
The legacy hash records raw link text, so the rewrite changes it. On Windows
without Developer Mode, a kept directory link becomes a junction, and the
legacy hash is not stable at all (see [Windows](#windows)).

## Mapping AWS CDK `followSymlinks` (TerraConstructs and similar L2s)

| AWS CDK `followSymlinks` | cdktn                                                                          |
| ------------------------ | ------------------------------------------------------------------------------ |
| `NEVER`                  | no bundler (core's behavior)                                                   |
| `EXTERNAL`               | `new DereferenceBundler({ follow: SymlinkFollow.EXTERNAL })`, `OUTPUT` hashing |
| `ALWAYS`                 | `new DereferenceBundler({ follow: SymlinkFollow.ALWAYS })`, `OUTPUT` hashing   |
| `BLOCK_EXTERNAL`         | not provided                                                                   |

To keep CDK's `exclude` behaviour, set the patterns on the asset (for the
source) and on the bundler's `ignoreStrategy` (for dereferenced content). CDK's
default glob mode matches a slash-free pattern against the basename at any
depth. `ExcludeIgnoreStrategy` anchors patterns at the root, so wrap the CDK
matcher in an `IIgnoreStrategy` to keep the same semantics. If the user also
passed `assetHashType: SOURCE` (or a custom hash) together with a follow mode,
the L2 should reject the combination or override it to `OUTPUT`.

### Differences from AWS CDK `SymlinkFollowMode`

These are compared against aws-cdk-lib's `core/lib/fs/copy.ts` and
`shouldFollow`.

- **Where links are followed.** CDK applies the follow mode to both the
  fingerprint and the copy. Here only the copy follows links, and identity
  comes from `OUTPUT` hashing of the result.
- **Internal or external.** CDK decides *lexically*: `path.resolve(dir, linkText)`
  is compared to the root with a plain `startsWith`, so `/src/app-other` counts
  as inside `/src/app`. This bundler compares *real* paths on path segment
  boundaries. A link that reaches outside only through another link is
  therefore treated as external.
- **Exclude paths behind an external link.** Under `ALWAYS`, CDK and this
  bundler both match content behind a link at the link's location. Under
  `EXTERNAL`, CDK matches it at the target's own path relative to the root
  (`../shared/node_modules`), so an anchored pattern such as
  `shared/node_modules` never matches there, and its gitignore mode throws on
  the `../` path. Basename patterns (`node_modules`, `*.map`) behave the same
  in both. This bundler uses the link's location in both modes.
- **Internal link text.** CDK copies internal links verbatim. This bundler
  rewrites an absolute internal link, or a link inside dereferenced content
  that points back into the source, as a relative link, so it stays valid
  inside the artifact.
- **Dangling links and excluded link targets.** CDK silently keeps a dangling
  link under `EXTERNAL` and keeps a link whose target it excluded. This
  bundler throws a named error.
- **Cycles.** CDK has no cycle detection. An `ALWAYS` copy of a link to an
  ancestor recurses until the filesystem fails. This bundler throws an error
  that names the chain.

## License

Mozilla Public License 2.0
