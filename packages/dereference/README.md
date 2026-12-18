# @cdktn/bundler-dereference

Asset bundler for [CDK Terrain](https://github.com/open-constructs/cdk-terrain)
that replaces symlinks with the contents of their targets. Requires cdktn
0.25.1 or later. CI builds and tests this package against cdktn 0.25.2,
matching the version used by the other bundler packages in this repo.

cdktn core never follows symlinks. It recreates them when it hashes, copies and
zips an asset. That is right for a link that resolves inside the asset, but a
relative link that points outside it can't ship portably. A `DIRECTORY` asset
keeps it pointing at its absolute location on the build machine. An `ARCHIVE`
asset rejects it under `canonicalAssetHashes`, and core's error points you to a
bundler that dereferences the link. Without the flag, the link is zipped as
written and dangles once extracted. (A POSIX absolute link such as `/opt/...`
is zipped as written either way.) Monorepos often symlink shared packages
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
(other than a POSIX absolute one) in an `ARCHIVE` built without this bundler,
instead of zipping a link that dangles. On Windows without Developer Mode the flag is required for a stable
hash (see [Windows](#windows)).

## Excluding files

The asset's own `exclude` / `ignoreStrategy` works as usual: core applies it to
the source before the bundler runs. That also holds for a link inside
dereferenced content that leads back into the asset: the bundler resolves it
against core's filtered copy (via `BundleOptions.originalSource`), so excluded
files stay out, and a link back to an excluded target is an error. Core only
sees what is inside the asset root, though. Content reached through an external
link is never filtered by core. To filter it, for example a linked workspace package's own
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
    the output.
  - Without an asset `exclude`, core hands the source over as is. With one,
    the bundler reads core's filtered copy, where in-root links are already
    relative and in normal form.
  - A link inside dereferenced content that points back into the source is
    rewritten relative to its new location.
- **`SymlinkFollow.ALWAYS`**: every link is replaced, and the output contains no
  symlinks.

Other rules:

- **Dangling links are errors**, with one exception below. The message names
  the link and its target. To ship without the link, exclude it with
  `ignoreStrategy`. Excluded entries are skipped before they are resolved. A
  link whose target is removed by the asset's own `exclude` dangles in the
  filtered input core hands the bundler, and fails the same way.
- **A dangling POSIX absolute link is kept under `EXTERNAL`.** A link such as
  `layer -> /opt/nodejs/lib`, meant to resolve only on the deploy target (a
  Lambda layer), is kept exactly as written when its target does not exist on
  the build machine, as core does without a bundler and AWS CDK does under
  `EXTERNAL`. Core stages and hashes it as written for `DIRECTORY` and
  `ARCHIVE`, with `canonicalAssetHashes` on or off. The trade-off: a mistyped
  absolute link now ships silently instead of failing the build. Only a
  single-`/` path counts (not a drive-letter or UNC path), and only the link
  itself: a relative link that leads to it still dangles and is an error.
  `ALWAYS` still throws, since it has no target to copy. On Windows it also
  throws: Node writes an absolute link text there as a drive path
  (`\\?\C:\opt\...`), which would no longer mean `/opt` on the deploy target.
  If the target does exist on the build machine, the link is handled like any
  other (dereferenced when it lies outside the source).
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

A dangling `/opt/...` link is an error on Windows even under `EXTERNAL` (see
[Behavior](#behavior)); exclude it, or build on Linux or macOS.

Node stores a link's text `\`-separated on Windows, and a kept link is written
that way. Error messages show link text with `/`, as core's do; core's hash and
archive record it with `/` too.

### Hash stability for trees without external links

When the source has no external links, the bundler output is the tree core
would have staged. The `OUTPUT` hash then equals the hash the same asset gets
without a bundler, for `DIRECTORY` and `ARCHIVE`, with `canonicalAssetHashes`
on or off. The exceptions are without `canonicalAssetHashes` and come from
link text that changes on the way to the output: an absolute link that points
inside the source, a relative one that climbs above the root on its way, or,
when the asset has an `exclude`, any in-root link that core's filtered input
re-expresses in normal form (`./sub/../a.txt` becomes `a.txt`). The legacy
hash records raw link text, so the change shows in it. On Windows
without Developer Mode, a kept directory link becomes a junction, and the
legacy hash is not stable at all (see [Windows](#windows)).

## Coming from AWS CDK `followSymlinks`

`SymlinkFollow.EXTERNAL` and `ALWAYS` correspond to AWS CDK's modes of the
same names, used with `OUTPUT` hashing. How CDK's `exclude` patterns map onto
this bundler, and where its behaviour differs from CDK's `copyDirectory`, is in
[docs/aws-cdk.md](https://github.com/cdktn-io/cdktn-bundlers/blob/main/packages/dereference/docs/aws-cdk.md).

## License

Mozilla Public License 2.0
