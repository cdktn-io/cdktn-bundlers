# @cdktn/bundler-dereference and AWS CDK `followSymlinks`

## Mapping (TerraConstructs and similar L2s)

| AWS CDK `followSymlinks` | cdktn                                                                          |
| ------------------------ | ------------------------------------------------------------------------------ |
| `NEVER`                  | no bundler (core's behavior)                                                   |
| `EXTERNAL`               | `new DereferenceBundler({ follow: SymlinkFollow.EXTERNAL })`, `OUTPUT` hashing |
| `ALWAYS`                 | `new DereferenceBundler({ follow: SymlinkFollow.ALWAYS })`, `OUTPUT` hashing   |
| `BLOCK_EXTERNAL`         | not provided                                                                   |

To keep CDK's `exclude` behaviour, set the patterns on the asset (for the
source) and on the bundler's `ignoreStrategy` (for dereferenced content). CDK's
default glob mode matches a slash-free pattern against the basename at any
depth. `ExcludeIgnoreStrategy` anchors patterns at the root (only `*.ext`
matches at any depth), so wrap the CDK matcher in an `IIgnoreStrategy` to keep
the same semantics. If the user also
passed `assetHashType: SOURCE` (or a custom hash) together with a follow mode,
the L2 should reject the combination or override it to `OUTPUT`.

## Differences from AWS CDK `SymlinkFollowMode`

These are compared against aws-cdk-lib v2.186.0 `core/lib/fs/copy.ts` and
`shouldFollow`, as vendored by TerraConstructs/base.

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
  rewrites an absolute internal link, a relative one whose text climbs above
  the root, or a link inside dereferenced content that points back into the
  source, as a relative link, so it stays valid inside the artifact.
- **Dangling links and excluded link targets.** CDK silently keeps any
  dangling link under `EXTERNAL`, fails with a bare `ENOENT` under `ALWAYS`,
  and keeps a link whose target it excluded. Under `EXTERNAL` this bundler
  matches CDK for a dangling POSIX absolute link (`/opt/...`, meant for the
  deploy target): it is kept as written, except on Windows, where Node cannot
  write that text. Every other case is a named error: a dangling relative
  link, any dangling link under `ALWAYS`, and a kept link whose target was
  excluded.
- **Cycles.** CDK has no cycle detection. An `ALWAYS` copy of a link to an
  ancestor recurses until the filesystem fails. This bundler throws an error
  that names the chain.
