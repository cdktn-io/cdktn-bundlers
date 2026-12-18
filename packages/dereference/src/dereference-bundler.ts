// Copyright (c) cdktn-io
// SPDX-License-Identifier: MPL-2.0

import * as fs from "fs";
import * as path from "path";
import {
  BundleOptions,
  BundleResult,
  IAssetBundler,
  IIgnoreStrategy,
} from "cdktn";

/**
 * Which symlinks {@link DereferenceBundler} replaces with their targets'
 * contents.
 *
 * Mirrors the two following modes of AWS CDK's `SymlinkFollowMode`. CDK's
 * `NEVER` is what cdktn core already does without a bundler, and
 * `BLOCK_EXTERNAL` has no use for a bundler whose job is to remove links, so
 * neither is offered.
 */
export enum SymlinkFollow {
  /**
   * Dereference only links whose resolved target lies outside the source
   * root. Links that resolve inside the root stay links. A kept link's text
   * is kept when it resolves in the output, otherwise it is rewritten as a
   * relative link (an absolute link, a link whose text climbs above the root,
   * or a link in dereferenced content that points back into the source).
   * A POSIX absolute link whose target does not exist on the build machine
   * (`/opt/...`) is kept as written, for the deploy target to resolve.
   */
  EXTERNAL = "external",

  /**
   * Dereference every link: the output contains no symlinks at all. Every
   * target must exist on the build machine.
   */
  ALWAYS = "always",
}

/**
 * Configuration for {@link DereferenceBundler}.
 */
export interface DereferenceBundlerProps {
  /**
   * Which links to replace with their targets' contents.
   *
   * @default SymlinkFollow.EXTERNAL
   */
  readonly follow?: SymlinkFollow;

  /**
   * Entries to leave out of the output, applied while copying.
   *
   * Paths are matched relative to the *output* root, so content brought in
   * through a dereferenced link is matched under the link's own path
   * (`shared/node_modules`, not the target's real path). An excluded link is
   * skipped before it is resolved, so excluding a dangling link avoids the
   * dangling-link error (or, for a dangling `/opt/...` link kept under
   * `SymlinkFollow.EXTERNAL`, leaves it out of the output).
   *
   * A link is first queried as a link (`isDirectory: false`, as core's
   * `lstat`-based walkers do). When it is about to be dereferenced into a
   * directory it is queried again with `isDirectory: true`, so a
   * directory-only pattern such as `node_modules/` matches a linked
   * `node_modules`. A link kept as a link is never re-queried. A strategy
   * with `pruneExcludedDirectories: false` is honoured as in core: excluded
   * directories are still descended so negations can re-include entries.
   *
   * Excluding the target of a link kept under `SymlinkFollow.EXTERNAL`
   * without excluding the link is an error, since the link would dangle.
   *
   * The asset's own `exclude` / `ignoreStrategy` is applied by core to the
   * source before the bundler runs, but never reaches content behind an
   * external link; this option is how to filter that content.
   *
   * @default - nothing is excluded
   */
  readonly ignoreStrategy?: IIgnoreStrategy;
}

/**
 * A directory on the descent chain, for cycle detection and error messages.
 */
interface ChainEntry {
  /** Real (fully resolved) path of the directory. */
  readonly real: string;
  /** How the walk reached it, e.g. `a/link -> ../shared`. */
  readonly label: string;
}

/**
 * Copies an asset source into the output directory, replacing symlinks with
 * the contents of their targets.
 *
 * cdktn core keeps symlinks as links when it hashes, copies and zips an
 * asset. That is correct for a link that resolves inside the artifact, but a
 * relative link pointing outside it (a monorepo package symlinked into a
 * function directory) cannot be shipped portably: under
 * `canonicalAssetHashes` core rejects it from an archive. This bundler
 * materializes those targets.
 *
 * **Use it with `assetHashType: AssetHashType.OUTPUT`.** The bundler has no
 * `bundlerKey`: under `OUTPUT` hashing core builds eagerly and hashes the
 * produced tree itself, which contains the dereferenced content, so a change
 * behind an external link changes the asset hash. Under the default `SOURCE`
 * hashing, core hashes the *source* tree, where an external link is recorded
 * only by its target path; a change behind the link would then leave the hash
 * (and the deployed artifact) stale. A bundler cannot yet require a hash
 * type, so this is not enforced.
 *
 * Behavior:
 *
 * - A link whose target cannot be resolved on the build machine (dangling)
 *   is an error naming the link, unless `ignoreStrategy` excludes it. The
 *   exception: under `EXTERNAL`, a dangling POSIX absolute link (`/opt/...`,
 *   such as a Lambda layer path that exists only on the deploy target) is
 *   kept exactly as written, as core and AWS CDK do. A mistyped absolute link
 *   therefore ships silently. `ALWAYS` still throws for it, and so does
 *   Windows, where Node cannot write that link text.
 * - A link kept under `EXTERNAL` whose target is not in the output (excluded
 *   by `ignoreStrategy`) is an error naming the link and the target.
 * - A link in dereferenced content that leads back into the asset source is
 *   resolved against the asset's filtered copy, so the asset's exclusions
 *   still apply; a link back to an excluded target is an error.
 * - Following a link into a directory that is already being copied (a link to
 *   an ancestor, or a loop of links) is an error naming the chain, rather than
 *   infinite recursion or duplicated content.
 * - A file source is resolved and copied as a single file
 *   (`BundleResult.file`).
 * - On Windows without Developer Mode a kept directory link becomes a
 *   junction; a kept file link is an error pointing at `SymlinkFollow.ALWAYS`.
 *   A junction's absolute target changes every synth, so only the canonical
 *   hash (`canonicalAssetHashes`) is stable there.
 * - Sockets, FIFOs and devices are skipped, as core's copy does.
 * - Regular files keep their permission bits.
 */
export class DereferenceBundler implements IAssetBundler {
  /**
   * Which links are dereferenced.
   */
  public readonly follow: SymlinkFollow;

  /**
   * Exclusions applied while copying, if any.
   */
  public readonly ignoreStrategy?: IIgnoreStrategy;

  /**
   * @param props - configuration; throws if `follow` is not a `SymlinkFollow`
   * value.
   */
  constructor(props: DereferenceBundlerProps = {}) {
    this.follow = props.follow ?? SymlinkFollow.EXTERNAL;
    this.ignoreStrategy = props.ignoreStrategy;
    if (!Object.values(SymlinkFollow).includes(this.follow)) {
      throw new Error(
        `DereferenceBundler: unsupported follow mode "${String(this.follow)}"`,
      );
    }
  }

  /**
   * Copy `options.source` into `options.outputDir`, dereferencing links as
   * configured, and return the output directory (or the copied file for a
   * file source). Throws on the errors listed on the class.
   */
  public bundle(options: BundleOptions): BundleResult {
    const { source, outputDir } = options;
    const root = resolveOrThrow(source, source, "the asset source");
    const rootStat = fs.statSync(root);

    if (!rootStat.isDirectory()) {
      // A file source has nothing below it to dereference; copy the resolved
      // file under the source's name.
      const target = path.join(outputDir, path.basename(source));
      fs.copyFileSync(root, target);
      return BundleResult.file(target);
    }

    const original = options.originalSource
      ? safeRealpath(options.originalSource)
      : undefined;
    new TreeCopier(
      root,
      original ?? root,
      outputDir,
      this.follow,
      this.ignoreStrategy,
    ).run();
    return BundleResult.directory(outputDir);
  }
}

/** An internal link recreated as a link in the output. */
interface KeptLink {
  readonly destPath: string;
  readonly relPath: string;
  /** Link text as messages show it (see `displayLinkText`). */
  readonly linkText: string;
  /** `/`-separated path of the real target relative to the source root. */
  readonly target: string;
}

/**
 * One copy of a source tree into an output directory.
 */
class TreeCopier {
  private readonly keptLinks: KeptLink[] = [];

  /**
   * @param root - real path of the tree being copied (core's filtered copy
   * when the asset has exclusions)
   * @param originalRoot - real path of the asset source before exclusions
   */
  constructor(
    private readonly root: string,
    private readonly originalRoot: string,
    private readonly outputRoot: string,
    private readonly follow: SymlinkFollow,
    private readonly ignore?: IIgnoreStrategy,
  ) {}

  public run(): void {
    this.copyDirectory(this.root, this.outputRoot, "", [
      { real: this.root, label: "." },
    ]);
    this.checkKeptLinks();
  }

  /**
   * Fail on a kept link whose target did not make it into the output.
   * `existsSync` follows the link, so chains and skipped files are covered.
   */
  private checkKeptLinks(): void {
    for (const link of this.keptLinks) {
      if (fs.existsSync(link.destPath)) {
        continue;
      }
      throw new Error(
        `DereferenceBundler: the symlink "${link.relPath}" -> ` +
          `"${link.linkText}" stays a link, but its target "${link.target}" ` +
          `is not in the output (excluded by ignoreStrategy, or not a file, ` +
          `directory or link). Exclude "${link.relPath}" as well, stop ` +
          `excluding the target, or use SymlinkFollow.ALWAYS to copy the ` +
          `target's content into the link's place.`,
      );
    }
  }

  private excludes(relativePath: string, isDirectory: boolean): boolean {
    return this.ignore?.ignores({ relativePath, isDirectory }) ?? false;
  }

  private get descendsExcluded(): boolean {
    return this.ignore?.pruneExcludedDirectories === false;
  }

  /**
   * Copy the children of `srcDir` (a link's real target, for dereferenced
   * content) into `destDir`, whose `/`-separated output path is `relDir`.
   */
  private copyDirectory(
    srcDir: string,
    destDir: string,
    relDir: string,
    chain: ChainEntry[],
  ): void {
    fs.mkdirSync(destDir, { recursive: true });
    for (const name of fs.readdirSync(srcDir).sort()) {
      const srcPath = path.join(srcDir, name);
      const destPath = path.join(destDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;
      const stat = fs.lstatSync(srcPath);

      if (this.excludes(relPath, stat.isDirectory())) {
        // Matches core's walkers: an excluded directory is still descended
        // (and materialized) when the strategy re-includes paths below it.
        if (stat.isDirectory() && this.descendsExcluded) {
          this.descend(srcPath, destPath, relPath, relPath, chain);
        }
        continue;
      }

      if (stat.isSymbolicLink()) {
        this.copyLink(srcPath, destPath, relPath, stat, chain);
      } else if (stat.isDirectory()) {
        this.descend(srcPath, destPath, relPath, relPath, chain);
      } else if (stat.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
      // Sockets, FIFOs and devices are skipped, as in core's copySync.
    }
  }

  private copyLink(
    linkPath: string,
    destPath: string,
    relPath: string,
    linkStat: fs.Stats,
    chain: ChainEntry[],
  ): void {
    const linkText = fs.readlinkSync(linkPath);
    const shown = displayLinkText(linkText);
    if (this.keepsDanglingAbsolute(linkPath, linkText)) {
      // Not recorded in keptLinks: its target is meant to exist only on the
      // deploy target. Typed "file" as core types a dangling link.
      fs.symlinkSync(linkText, destPath, "file");
      preserveLinkMode(destPath, linkStat);
      return;
    }
    const real = this.intoFilteredSource(
      resolveOrThrow(
        linkPath,
        relPath,
        `symlink "${relPath}" -> "${shown}"`,
        chain,
        this.danglingAbsoluteHint(linkText),
      ),
      relPath,
      shown,
    );
    const internal = isWithin(this.root, real);
    const targetStat = fs.statSync(real);

    if (this.follow === SymlinkFollow.EXTERNAL && internal) {
      const text = this.internalLinkText(linkPath, linkText, relPath, real);
      this.createLink(text, real, destPath, relPath, targetStat.isDirectory());
      preserveLinkMode(destPath, linkStat);
      this.keptLinks.push({
        destPath,
        relPath,
        linkText: displayLinkText(text),
        target: toSlash(path.relative(this.root, real)),
      });
      return;
    }

    if (targetStat.isDirectory()) {
      // Asked again as the directory it becomes, so a directory-only pattern
      // (`node_modules/`) matches a linked directory.
      if (this.excludes(relPath, true) && !this.descendsExcluded) {
        return;
      }
      this.descend(real, destPath, relPath, `${relPath} -> ${shown}`, chain);
    } else if (targetStat.isFile()) {
      fs.copyFileSync(real, destPath);
    }
    // A link to a socket, FIFO or device is skipped like the entry itself.
  }

  /**
   * Whether a link is a POSIX absolute link (`/opt/...`) that dangles on the
   * build machine and is kept verbatim under `EXTERNAL`, as core and CDK do.
   * Not on Windows: Node writes an absolute link text there as a drive path.
   */
  private keepsDanglingAbsolute(linkPath: string, linkText: string): boolean {
    if (
      this.follow !== SymlinkFollow.EXTERNAL ||
      process.platform === "win32" ||
      !isPortableAbsolute(linkText)
    ) {
      return false;
    }
    try {
      fs.realpathSync(linkPath);
      return false;
    } catch (e: any) {
      return e?.code === "ENOENT" || e?.code === "ENOTDIR";
    }
  }

  /** Why a dangling POSIX absolute link was not kept, for the error. */
  private danglingAbsoluteHint(linkText: string): string {
    if (!isPortableAbsolute(linkText)) {
      return "";
    }
    if (this.follow === SymlinkFollow.ALWAYS) {
      return (
        ` SymlinkFollow.ALWAYS needs every target on the build machine; ` +
        `SymlinkFollow.EXTERNAL keeps a dangling absolute link as written.`
      );
    }
    if (process.platform === "win32") {
      return (
        ` On Windows an absolute link cannot be kept as written (Node stores ` +
        `it as a drive path); exclude it, or build on Linux or macOS.`
      );
    }
    return "";
  }

  /**
   * Create a kept link typed from its target, as core's `copySync` does; on
   * Windows EPERM a directory link falls back to a junction into the output.
   */
  private createLink(
    linkText: string,
    real: string,
    destPath: string,
    relPath: string,
    isDirectory: boolean,
  ): void {
    try {
      fs.symlinkSync(linkText, destPath, isDirectory ? "dir" : "file");
    } catch (e: any) {
      if (process.platform !== "win32" || e?.code !== "EPERM") {
        throw e;
      }
      if (isDirectory) {
        fs.symlinkSync(this.outputPathOf(real), destPath, "junction");
        return;
      }
      throw new Error(
        `DereferenceBundler: cannot create the file symlink "${relPath}" -> ` +
          `"${displayLinkText(linkText)}": ${e.message}. On Windows a file symlink needs ` +
          `Developer Mode or an elevated shell (directory links fall back to ` +
          `junctions). Enable Developer Mode, or use SymlinkFollow.ALWAYS to ` +
          `copy link targets instead of linking them.`,
      );
    }
  }

  /**
   * Map a target in the unfiltered asset source (reached from dereferenced
   * content) onto core's filtered copy, so the asset's exclusions still apply.
   */
  private intoFilteredSource(
    real: string,
    relPath: string,
    shownLinkText: string,
  ): string {
    if (
      this.originalRoot === this.root ||
      isWithin(this.root, real) ||
      !isWithin(this.originalRoot, real)
    ) {
      return real;
    }
    const inSource = path.relative(this.originalRoot, real);
    const mapped = path.join(this.root, inSource);
    if (!fs.existsSync(mapped)) {
      throw new Error(
        `DereferenceBundler: the symlink "${relPath}" -> "${shownLinkText}" leads ` +
          `back into the asset source at "${toSlash(inSource) || "."}", which ` +
          `the asset's exclude/ignoreStrategy removed. Exclude "${relPath}" ` +
          `with the bundler's ignoreStrategy, or stop excluding the target.`,
      );
    }
    return mapped;
  }

  /**
   * Where `real`, a real path inside the source root, lands in the output.
   */
  private outputPathOf(real: string): string {
    return path.join(this.outputRoot, path.relative(this.root, real));
  }

  /**
   * Descend into a directory, refusing to re-enter one already on the chain.
   */
  private descend(
    srcDir: string,
    destDir: string,
    relPath: string,
    label: string,
    chain: ChainEntry[],
  ): void {
    const real = fs.realpathSync(srcDir);
    const loop = chain.findIndex((entry) => entry.real === real);
    if (loop !== -1) {
      const path_ = [...chain.map((e) => e.label), label].join(" => ");
      throw new Error(
        `DereferenceBundler: symlink cycle at "${relPath}": it leads back to ` +
          `"${chain[loop].label}" (${real}), which is already being copied. ` +
          `Chain: ${path_}. Exclude the link with ignoreStrategy, or use ` +
          `SymlinkFollow.EXTERNAL if the link points inside the source.`,
      );
    }
    this.copyDirectory(srcDir, destDir, relPath, [...chain, { real, label }]);
  }

  /**
   * A relative source link whose lexical walk never leaves the root and ends
   * at `real` is kept verbatim; anything else is rewritten for the output.
   */
  private internalLinkText(
    linkPath: string,
    linkText: string,
    relPath: string,
    real: string,
  ): string {
    const linkIsInSourceTree =
      path.join(this.root, ...relPath.split("/")) === linkPath;
    if (
      linkIsInSourceTree &&
      !path.isAbsolute(linkText) &&
      lexicalWalkStaysInRoot(relPath, linkText) &&
      safeRealpath(path.resolve(path.dirname(linkPath), linkText)) === real
    ) {
      return linkText;
    }
    const outputLink = path.join(this.outputRoot, ...relPath.split("/"));
    return (
      path.relative(path.dirname(outputLink), this.outputPathOf(real)) || "."
    );
  }
}

/**
 * Resolve `p` to its real path, turning ENOENT and ELOOP into errors that name
 * the offending entry.
 */
function resolveOrThrow(
  p: string,
  relPath: string,
  what: string,
  chain?: ChainEntry[],
  hint = "",
): string {
  try {
    return fs.realpathSync(p);
  } catch (e: any) {
    const via = chain
      ? ` (reached via ${chain.map((c) => c.label).join(" => ")})`
      : "";
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      throw new Error(
        `DereferenceBundler: dangling ${what}: its target does not exist${via}. ` +
          `Remove the link or exclude "${relPath}" with ignoreStrategy. If ` +
          `the asset's own exclude/ignoreStrategy removes the target, exclude ` +
          `the link there too or stop excluding the target.${hint}`,
      );
    }
    if (e?.code === "ELOOP") {
      throw new Error(
        `DereferenceBundler: symlink cycle at ${what}: the links resolve back ` +
          `to themselves${via}.`,
      );
    }
    throw e;
  }
}

/**
 * Whether `linkText`, read from the link at root-relative `relPath`, never
 * climbs above the root on its way (`../app/lib` from root `app` does).
 */
function lexicalWalkStaysInRoot(relPath: string, linkText: string): boolean {
  let depth = relPath.split("/").length - 1;
  const separators = process.platform === "win32" ? /[\\/]/ : /\//;
  for (const segment of linkText.split(separators)) {
    if (segment === "..") {
      depth--;
      if (depth < 0) {
        return false;
      }
    } else if (segment !== "" && segment !== ".") {
      depth++;
    }
  }
  return true;
}

const WINDOWS_ROOTED = /^(?:[A-Za-z]:\/|\/\/)/;

/**
 * Whether link text is a POSIX absolute path (one leading `/`, not a drive
 * letter or UNC path), matching core's `isPortableAbsolute`.
 */
function isPortableAbsolute(linkText: string): boolean {
  const normalized = linkText.split("\\").join("/");
  return normalized.startsWith("/") && !WINDOWS_ROOTED.test(normalized);
}

/**
 * Link text as messages show it: `/`-separated on Windows, as core's errors
 * show it; elsewhere verbatim, since `\` is an ordinary filename character.
 */
function displayLinkText(linkText: string): string {
  return process.platform === "win32"
    ? linkText.split("\\").join("/")
    : linkText;
}

function toSlash(p: string): string {
  return p.split(path.sep).join("/");
}

function safeRealpath(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * Whether `p` is `root` or lies below it. Both must be real paths.
 */
function isWithin(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Carry a link's own mode over where `lchmod` exists (macOS), since the
 * canonical hash records it; Linux link modes are always 0777.
 */
function preserveLinkMode(dest: string, linkStat: fs.Stats): void {
  const lchmod = (fs as any).lchmodSync as
    ((p: string, mode: number) => void) | undefined;
  if (typeof lchmod !== "function") {
    return;
  }
  try {
    lchmod(dest, linkStat.mode & 0o7777);
  } catch {
    // Best effort: only the hash of the produced tree is affected.
  }
}
