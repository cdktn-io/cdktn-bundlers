// Copyright (c) cdktn-io
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import {
  AssetHashType,
  AssetType,
  BundleOptions,
  BundleOutputType,
  BundleResult,
  ExcludeIgnoreStrategy,
  IAssetBundler,
  IIgnoreStrategy,
} from "cdktn";
import { DereferenceBundler, SymlinkFollow } from "../dereference-bundler";
import {
  assetHash,
  cleanupTmpDirs,
  Entry,
  listTree,
  readLink,
  readZip,
  synthAsset,
  symlink,
  tmpDir,
  writeTree,
} from "./helpers";
import {
  describeIfDirLinks,
  describeIfFifos,
  describeIfSymlinks,
  testIfDirLinks,
  testIfSymlinks,
  testIfSymlinksAndPosix,
} from "./capabilities";

afterEach(cleanupTmpDirs);

/**
 * A monorepo-shaped fixture: `app/` is the asset source; `shared/` and
 * `config.json` live beside it and are symlinked in.
 */
function monorepo(): { base: string; app: string } {
  const base = tmpDir();
  writeTree(base, {
    "shared/index.js": "shared v1",
    "shared/lib/deep.js": "deep",
    "config.json": '{"v":1}',
    "app/index.js": "app",
    "app/lib/util.js": "util",
    "app/util-link.js": { link: "lib/util.js", type: "file" },
    "app/lib-link": { link: "lib", type: "dir" },
    "app/shared": { link: "../shared", type: "dir" },
    "app/config.json": { link: "../config.json", type: "file" },
  });
  return { base, app: path.join(base, "app") };
}

/** Run the bundler directly, without core, into a fresh output dir. */
function bundleDirect(
  source: string,
  bundler = new DereferenceBundler(),
): string {
  const outputDir = tmpDir("bundler-dereference-direct-");
  const result = bundler.bundle({ source, outputDir });
  expect(result.outputType).toBe(BundleOutputType.DIRECTORY);
  expect(result.path).toBe(outputDir);
  return outputDir;
}

describe("DereferenceBundler", () => {
  test("has no bundlerKey and defaults to EXTERNAL", () => {
    const bundler = new DereferenceBundler();
    expect((bundler as IAssetBundler).bundlerKey).toBeUndefined();
    expect(bundler.follow).toBe(SymlinkFollow.EXTERNAL);
  });

  test("rejects a follow mode it does not offer", () => {
    expect(
      () => new DereferenceBundler({ follow: "never" as SymlinkFollow }),
    ).toThrow('DereferenceBundler: unsupported follow mode "never"');
  });

  describeIfSymlinks("a change behind an external link", () => {
    test("is missed under SOURCE hashing (why OUTPUT is required)", () => {
      const { base, app } = monorepo();
      const config = {
        path: app,
        type: AssetType.ARCHIVE,
        assetHashType: AssetHashType.SOURCE,
        bundler: new DereferenceBundler(),
      };
      const before = synthAsset(config);
      fs.writeFileSync(path.join(base, "shared/index.js"), "shared v2");
      const after = synthAsset({
        ...config,
        bundler: new DereferenceBundler(),
      });

      // Same hash, different bytes: the stale-deploy failure mode.
      expect(after.assetHash).toEqual(before.assetHash);
      expect(readZip(after.staged)["shared/index.js"].data).toBe("shared v2");
    });
  });

  describeIfSymlinks(
    "an absolute internal link under OUTPUT, against SOURCE without a bundler",
    () => {
      function linkFreeOfExternals(): string {
        const base = tmpDir();
        writeTree(base, {
          "src/index.js": "index",
          "src/lib/a.js": "a",
          "src/lib/nested/b.js": "b",
          "src/empty": { dir: true },
          "src/bin/run.sh": "#!/bin/sh\necho hi\n",
          "src/a-link.js": { link: "lib/a.js", type: "file" },
          "src/lib-link": { link: "lib", type: "dir" },
          "src/lib/nested/up.js": { link: "../a.js", type: "file" },
        });
        fs.chmodSync(path.join(base, "src/bin/run.sh"), 0o755);
        return path.join(base, "src");
      }

      const matrix: Array<[string, boolean, AssetType]> = [
        ["canonical, DIRECTORY", true, AssetType.DIRECTORY],
        ["canonical, ARCHIVE", true, AssetType.ARCHIVE],
        ["legacy, DIRECTORY", false, AssetType.DIRECTORY],
        ["legacy, ARCHIVE", false, AssetType.ARCHIVE],
      ];

      test.each(matrix)(
        "%s: with an absolute internal link, which is rewritten relative",
        (_label, canonical, type) => {
          const src = linkFreeOfExternals();
          symlink(
            path.join(src, "lib/a.js"),
            path.join(src, "abs-link.js"),
            "file",
          );
          const plain = assetHash({ path: src, type }, canonical);
          const bundled = assetHash(
            {
              path: src,
              type,
              assetHashType: AssetHashType.OUTPUT,
              bundler: new DereferenceBundler(),
            },
            canonical,
          );
          // The canonical scheme records an in-root target relative to the
          // root, so the rewrite is invisible to it; the legacy scheme hashes
          // the raw link text.
          if (canonical) {
            expect(bundled).toEqual(plain);
          } else {
            expect(bundled).not.toEqual(plain);
          }
        },
      );
    },
  );

  describeIfSymlinks("internal links", () => {
    test("are preserved as links under EXTERNAL; external ones are dereferenced", () => {
      const { app } = monorepo();
      expect(listTree(bundleDirect(app))).toEqual({
        "config.json": 'file:{"v":1}',
        "index.js": "file:app",
        lib: "dir",
        "lib/util.js": "file:util",
        "lib-link": "link:lib",
        shared: "dir",
        "shared/index.js": "file:shared v1",
        "shared/lib": "dir",
        "shared/lib/deep.js": "file:deep",
        "util-link.js": "link:lib/util.js",
      });
    });

    test("are dereferenced under ALWAYS", () => {
      const { app } = monorepo();
      const out = bundleDirect(
        app,
        new DereferenceBundler({ follow: SymlinkFollow.ALWAYS }),
      );
      const tree = listTree(out);
      expect(Object.values(tree).some((v) => v.startsWith("link:"))).toBe(
        false,
      );
      expect(tree["util-link.js"]).toBe("file:util");
      expect(tree["lib-link/util.js"]).toBe("file:util");
    });

    test("an absolute internal link staged through core is relative (core hands over the unfiltered source as is)", () => {
      const { app } = monorepo();
      symlink(
        path.join(app, "lib/util.js"),
        path.join(app, "lib/abs.js"),
        "file",
      );
      const { staged } = synthAsset({
        path: app,
        type: AssetType.DIRECTORY,
        assetHashType: AssetHashType.OUTPUT,
        bundler: new DereferenceBundler(),
      });
      expect(readLink(path.join(staged, "lib/abs.js"))).toBe("util.js");
      expect(fs.readFileSync(path.join(staged, "lib/abs.js"), "utf8")).toBe(
        "util",
      );
    });

    test("a relative link that climbs out of the root and back in is rewritten", () => {
      const base = tmpDir();
      writeTree(base, {
        "app/lib/u.js": "u",
        "app/q": { link: "../app/lib", type: "dir" },
        "app/sub/r": { link: "../../app/lib/u.js", type: "file" },
      });
      const out = bundleDirect(path.join(base, "app"));
      expect(readLink(path.join(out, "q"))).toBe("lib");
      expect(readLink(path.join(out, "sub/r"))).toBe("../lib/u.js");
      expect(fs.readFileSync(path.join(out, "sub/r"), "utf8")).toBe("u");
    });

    test("a link inside dereferenced content that points back into the source is rewritten for its new location", () => {
      const { base, app } = monorepo();
      // shared/back -> ../app/lib (internal by target, but written relative
      // to shared/, which lands at app-output/shared/).
      symlink("../app/lib", path.join(base, "shared/back"), "dir");
      const out = bundleDirect(app);
      expect(readLink(path.join(out, "shared/back"))).toBe("../lib");
      expect(
        fs.readFileSync(path.join(out, "shared/back/util.js"), "utf8"),
      ).toBe("util");
    });
  });

  describeIfSymlinks("cycles", () => {
    test("a link to an ancestor throws under ALWAYS, naming the chain", () => {
      const base = tmpDir();
      writeTree(base, {
        "a/file": "x",
        "a/link": { link: "../", type: "dir" },
      });
      expect(() =>
        bundleDirect(
          base,
          new DereferenceBundler({ follow: SymlinkFollow.ALWAYS }),
        ),
      ).toThrow(
        /^DereferenceBundler: symlink cycle at "a\/link": it leads back to "\." .*Chain: \. => a => a\/link -> \.\.\//,
      );
    });

    test("the same link is kept as a link under EXTERNAL", () => {
      const base = tmpDir();
      writeTree(base, {
        "a/file": "x",
        "a/link": { link: "../", type: "dir" },
      });
      expect(readLink(path.join(bundleDirect(base), "a/link"))).toBe("../");
    });

    test("an external link to a directory containing the source throws under EXTERNAL", () => {
      const base = tmpDir();
      writeTree(base, {
        "app/index.js": "x",
        "app/up": { link: "..", type: "dir" },
      });
      expect(() => bundleDirect(path.join(base, "app"))).toThrow(
        /symlink cycle at "up\/app": it leads back to "\." .*Chain: \. => up -> \.\. => up\/app/,
      );
    });

    test("a cycle between external directories throws", () => {
      const base = tmpDir();
      writeTree(base, {
        "app/index.js": "x",
        "app/ext": { link: "../ext", type: "dir" },
        "ext/file": "y",
        "ext/again": { link: "../ext", type: "dir" },
      });
      expect(() => bundleDirect(path.join(base, "app"))).toThrow(
        /symlink cycle at "ext\/again".*Chain: \. => ext -> \.\.\/ext => ext\/again -> \.\.\/ext/,
      );
    });

    test("a loop of links (ELOOP) throws", () => {
      const base = tmpDir();
      writeTree(base, {
        "a.js": { link: "b.js", type: "file" },
        "b.js": { link: "a.js", type: "file" },
      });
      expect(() => bundleDirect(base)).toThrow(
        /DereferenceBundler: symlink cycle at symlink "a.js" -> "b.js"/,
      );
    });
  });

  describeIfSymlinks("dangling links", () => {
    test.each([SymlinkFollow.EXTERNAL, SymlinkFollow.ALWAYS])(
      "throw with the link path (%s)",
      (follow) => {
        const base = tmpDir();
        writeTree(base, {
          "index.js": "x",
          "lib/missing.js": { link: "../nope.js", type: "file" },
        });
        expect(() =>
          bundleDirect(base, new DereferenceBundler({ follow })),
        ).toThrow(
          'DereferenceBundler: dangling symlink "lib/missing.js" -> "../nope.js"',
        );
      },
    );

    test.each<[NodeJS.Platform, string]>([
      ["win32", "../nope.js"],
      ["linux", "..\\nope.js"],
    ])(
      "show the link text with `/` on Windows only (%s)",
      (platform, shown) => {
        const base = tmpDir();
        writeTree(base, {
          "missing.js": { link: "..\\nope.js", type: "file" },
        });
        expect(() => onPlatform(platform, () => bundleDirect(base))).toThrow(
          `dangling symlink "missing.js" -> "${shown}"`,
        );
      },
    );

    test("inside dereferenced content name the chain that reached them", () => {
      const { base, app } = monorepo();
      symlink("../gone", path.join(base, "shared/lib/dead"), "dir");
      expect(() => bundleDirect(app)).toThrow(
        /dangling symlink "shared\/lib\/dead" -> "\.\.\/gone": its target does not exist \(reached via \. => shared -> \.\.\/shared => shared\/lib\)/,
      );
    });

    test("are skipped when ignoreStrategy excludes them", () => {
      const base = tmpDir();
      writeTree(base, {
        "index.js": "x",
        "lib/missing.js": { link: "../nope.js", type: "file" },
      });
      const out = bundleDirect(
        base,
        new DereferenceBundler({
          ignoreStrategy: new ExcludeIgnoreStrategy(["lib/missing.js"]),
        }),
      );
      expect(listTree(out)).toEqual({ "index.js": "file:x", lib: "dir" });
    });
  });

  // Gated on POSIX: Windows cannot store `/opt/...` as a link's text.
  describe("a dangling POSIX absolute link (deploy-target path)", () => {
    const LAYER = "/opt/cdktn-bundler-dereference-missing/lib";

    beforeAll(() => expect(fs.existsSync(LAYER)).toBe(false));

    /** `app/layer` and `shared/layer` (behind `app/shared`) dangle. */
    function layerTree(): { base: string; app: string } {
      const { base, app } = monorepo();
      symlink(LAYER, path.join(app, "layer"), "file");
      symlink(LAYER, path.join(base, "shared/layer"), "file");
      return { base, app };
    }

    testIfSymlinksAndPosix("is kept as written under EXTERNAL, in the root and in dereferenced content", () => {
      const out = bundleDirect(layerTree().app);
      expect(readLink(path.join(out, "layer"))).toBe(LAYER);
      expect(readLink(path.join(out, "shared/layer"))).toBe(LAYER);
      expect(fs.readFileSync(path.join(out, "shared/index.js"), "utf8")).toBe(
        "shared v1",
      );
    });

    testIfSymlinksAndPosix("is kept when a path segment is a file (ENOTDIR)", () => {
      const base = tmpDir();
      writeTree(base, { "index.js": "x" });
      const text = path.join(base, "index.js", "sub");
      symlink(text, path.join(base, "l"), "file");
      expect(readLink(path.join(bundleDirect(base), "l"))).toBe(text);
    });

    testIfSymlinksAndPosix("throws under ALWAYS, pointing at EXTERNAL", () => {
      const { app } = layerTree();
      expect(() =>
        bundleDirect(
          app,
          new DereferenceBundler({ follow: SymlinkFollow.ALWAYS }),
        ),
      ).toThrow(
        /dangling symlink "layer" -> "\/opt\/cdktn-bundler-dereference-missing\/lib".*SymlinkFollow\.EXTERNAL keeps a dangling absolute link as written/,
      );
    });

    testIfSymlinksAndPosix("throws on Windows, where the text cannot be kept", () => {
      const { app } = layerTree();
      expect(() => onPlatform("win32", () => bundleDirect(app))).toThrow(
        /dangling symlink "layer" -> "\/opt\/.*On Windows an absolute link cannot be kept as written/,
      );
    });

    testIfSymlinksAndPosix("a relative link to it still throws as dangling (EXTERNAL)", () => {
      const { app } = layerTree();
      symlink("layer", path.join(app, "via"), "file");
      expect(() => bundleDirect(app)).toThrow(
        'DereferenceBundler: dangling symlink "via" -> "layer"',
      );
    });

    const cells: Array<[string, boolean, AssetType]> = [
      ["canonical, DIRECTORY", true, AssetType.DIRECTORY],
      ["canonical, ARCHIVE", true, AssetType.ARCHIVE],
      ["legacy, DIRECTORY", false, AssetType.DIRECTORY],
      ["legacy, ARCHIVE", false, AssetType.ARCHIVE],
    ];

    testIfSymlinksAndPosix.each(cells)(
      "%s: core stages it verbatim with a stable hash",
      (_label, canonical, type) => {
        const { app } = layerTree();
        const config = {
          path: app,
          type,
          assetHashType: AssetHashType.OUTPUT,
          bundler: new DereferenceBundler(),
        };
        const first = synthAsset(config, canonical);
        const second = synthAsset(config, canonical);
        expect(second.assetHash).toEqual(first.assetHash);
        for (const entry of ["layer", "shared/layer"]) {
          if (type === AssetType.ARCHIVE) {
            expect(readZip(first.staged)[entry]).toMatchObject({
              kind: "symlink",
              data: LAYER,
            });
          } else {
            expect(readLink(path.join(first.staged, entry))).toBe(LAYER);
          }
        }
      },
    );
  });

  describeIfSymlinks("ignoreStrategy", () => {
    test("filters the output, matching dereferenced content under the link's path", () => {
      const { base, app } = monorepo();
      writeTree(base, {
        "shared/node_modules/dep/index.js": "dep",
        "shared/index.js.map": "map",
        "app/index.js.map": "map",
      });
      const out = bundleDirect(
        app,
        new DereferenceBundler({
          ignoreStrategy: new ExcludeIgnoreStrategy([
            "*.map",
            "shared/node_modules",
          ]),
        }),
      );
      const tree = listTree(out);
      expect(tree["shared/index.js"]).toBe("file:shared v1");
      expect(Object.keys(tree).filter((k) => k.endsWith(".map"))).toEqual([]);
      expect(tree["shared/node_modules"]).toBeUndefined();
    });

    test("can filter in place of the asset-level exclude", () => {
      const { app } = monorepo();
      fs.writeFileSync(path.join(app, "index.js.map"), "map");
      const { staged } = synthAsset({
        path: app,
        type: AssetType.ARCHIVE,
        assetHashType: AssetHashType.OUTPUT,
        bundler: new DereferenceBundler({
          ignoreStrategy: new ExcludeIgnoreStrategy(["*.map"]),
        }),
      });
      const zip = readZip(staged);
      expect(zip["shared/index.js"].data).toBe("shared v1");
      expect(zip["index.js.map"]).toBeUndefined();
    });
  });

  /** `ext/back` leads from dereferenced content back into `app/lib`. */
  function backLinkTree(): string {
    const base = tmpDir();
    writeTree(base, {
      "ext/x.js": "x",
      "ext/back": { link: "../app/lib", type: "dir" },
      "app/lib/u.js": "u",
      "app/lib/u.test.js": "t",
      "app/e": { link: "../ext", type: "dir" },
    });
    return path.join(base, "app");
  }

  function stageExcluding(follow: SymlinkFollow, exclude: string[]) {
    return synthAsset({
      path: backLinkTree(),
      type: AssetType.DIRECTORY,
      assetHashType: AssetHashType.OUTPUT,
      exclude,
      bundler: new DereferenceBundler({ follow }),
    }).staged;
  }

  // Junction fixtures pass here too; the tests in the next block assert the
  // relative text of a link, which a junction does not keep.
  describeIfDirLinks("a back-link into an asset with an exclude", () => {
    test("a back-link from dereferenced content copies the filtered source (ALWAYS)", () => {
      expect(
        listTree(stageExcluding(SymlinkFollow.ALWAYS, ["*.test.js"])),
      ).toEqual({
        e: "dir",
        "e/back": "dir",
        "e/back/u.js": "file:u",
        "e/x.js": "file:x",
        lib: "dir",
        "lib/u.js": "file:u",
      });
    });
  });

  describeIfSymlinks(
    "asset-level exclude (core filters the bundler input)",
    () => {
      // Core's filtered input copy recreates an escaping link at its absolute
      // real target, so a relative escape still resolves there.
      test("a relative escaping link survives the filtered copy", () => {
        const { app } = monorepo();
        fs.writeFileSync(path.join(app, "index.js.map"), "map");
        const { staged } = synthAsset({
          path: app,
          type: AssetType.ARCHIVE,
          assetHashType: AssetHashType.OUTPUT,
          exclude: ["*.map"],
          bundler: new DereferenceBundler(),
        });
        const zip = readZip(staged);
        expect(zip["config.json"].data).toBe('{"v":1}');
        expect(zip["shared/index.js"].data).toBe("shared v1");
        expect(zip["index.js.map"]).toBeUndefined();
      });

      test("an absolute escaping link survives the filtered copy", () => {
        const { base } = monorepo();
        const app2 = path.join(base, "app2");
        writeTree(app2, {
          "index.js": "app2",
          "index.js.map": "map",
          shared: { link: path.join(base, "shared"), type: "dir" },
        });
        const { staged } = synthAsset({
          path: app2,
          type: AssetType.ARCHIVE,
          assetHashType: AssetHashType.OUTPUT,
          exclude: ["*.map"],
          bundler: new DereferenceBundler(),
        });
        const zip = readZip(staged);
        expect(zip["shared/index.js"].data).toBe("shared v1");
        expect(zip["index.js.map"]).toBeUndefined();
      });

      test("a back-link from dereferenced content stays a link into the filtered source (EXTERNAL)", () => {
        expect(
          listTree(stageExcluding(SymlinkFollow.EXTERNAL, ["*.test.js"])),
        ).toEqual({
          e: "dir",
          "e/back": "link:../lib",
          "e/x.js": "file:x",
          lib: "dir",
          "lib/u.js": "file:u",
        });
      });

      test.each([SymlinkFollow.EXTERNAL, SymlinkFollow.ALWAYS])(
        "a back-link to a target the asset excludes throws (%s)",
        (follow) => {
          expect(() => stageExcluding(follow, ["lib"])).toThrow(
            /symlink "e\/back" -> "\.\.\/app\/lib" leads back into the asset source at "lib", which the asset's exclude\/ignoreStrategy removed/,
          );
        },
      );
    },
  );

  describeIfSymlinks("ARCHIVE contents", () => {
    test("EXTERNAL: external targets are regular entries, internal links stay symlink entries", () => {
      const { app } = monorepo();
      const { staged } = synthAsset({
        path: app,
        type: AssetType.ARCHIVE,
        assetHashType: AssetHashType.OUTPUT,
        bundler: new DereferenceBundler(),
      });
      expect(path.basename(staged)).toBe("archive.zip");
      const zip = readZip(staged);
      expect(
        Object.fromEntries(
          Object.values(zip).map((e) => [e.name, `${e.kind}:${e.data}`]),
        ),
      ).toEqual({
        "config.json": 'file:{"v":1}',
        "index.js": "file:app",
        "lib/util.js": "file:util",
        "lib-link": "symlink:lib",
        "shared/index.js": "file:shared v1",
        "shared/lib/deep.js": "file:deep",
        "util-link.js": "symlink:lib/util.js",
      });
    });

    test("ALWAYS: the archive has no symlink entries", () => {
      const { app } = monorepo();
      const { staged } = synthAsset({
        path: app,
        type: AssetType.ARCHIVE,
        assetHashType: AssetHashType.OUTPUT,
        bundler: new DereferenceBundler({ follow: SymlinkFollow.ALWAYS }),
      });
      const zip = readZip(staged);
      expect(Object.values(zip).every((e) => e.kind === "file")).toBe(true);
      expect(zip["lib-link/util.js"].data).toBe("util");
      expect(zip["util-link.js"].data).toBe("util");
      expect(zip["shared/lib/deep.js"].data).toBe("deep");
    });

    testIfSymlinksAndPosix(
      "preserves the executable bit of dereferenced files",
      () => {
        const { base, app } = monorepo();
        writeTree(base, { "tools/run.sh": "#!/bin/sh\n" });
        fs.chmodSync(path.join(base, "tools/run.sh"), 0o755);
        symlink("../tools/run.sh", path.join(app, "run.sh"), "file");
        const out = bundleDirect(app);
        expect(fs.statSync(path.join(out, "run.sh")).mode & 0o777).toBe(0o755);
      },
    );
  });

  testIfSymlinks("a file source is copied through as a file result", () => {
    const base = tmpDir();
    writeTree(base, {
      "real.txt": "hi",
      "link.txt": { link: "real.txt", type: "file" },
    });
    const outputDir = tmpDir();
    const result = new DereferenceBundler().bundle({
      source: path.join(base, "link.txt"),
      outputDir,
    });
    expect(result.outputType).toBe(BundleOutputType.FILE);
    expect(result.path).toBe(path.join(outputDir, "link.txt"));
    expect(fs.lstatSync(result.path!).isFile()).toBe(true);
  });
});

/**
 * A pnpm-style tree inside the source: top-level packages and their
 * dependencies are directory links into `.pnpm/`. `a@1`'s link to `b` points
 * at a sibling the sorted walk has not copied yet.
 */
function pnpmTree(): string {
  const base = tmpDir();
  writeTree(base, {
    "app/index.js": "app",
    "app/node_modules/.pnpm/a@1/node_modules/a/index.js": "a",
    "app/node_modules/.pnpm/a@1/node_modules/b": {
      link: "../../b@1/node_modules/b",
      type: "dir",
    },
    "app/node_modules/.pnpm/b@1/node_modules/b/index.js": "b",
    "app/node_modules/a": { link: ".pnpm/a@1/node_modules/a", type: "dir" },
  });
  return path.join(base, "app");
}

// The module object itself: `import * as` yields a getter-only copy that
// jest cannot spy on, while the code under test reads through to this one.
import nodeFs = require("fs");

const B_LINK = "node_modules/.pnpm/a@1/node_modules/b";

function eperm(): Error {
  const err: any = new Error("EPERM: operation not permitted, symlink");
  err.code = "EPERM";
  return err;
}

/** Run `fn` with `process.platform` reporting `platform`. */
function onPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", { value: original });
  }
}

describe("Windows link handling", () => {
  afterEach(() => jest.restoreAllMocks());

  testIfDirLinks(
    "a pnpm-style tree keeps its directory links (EXTERNAL)",
    () => {
      const out = bundleDirect(pnpmTree());
      for (const link of ["node_modules/a", B_LINK]) {
        expect(fs.lstatSync(path.join(out, link)).isSymbolicLink()).toBe(true);
        expect(fs.statSync(path.join(out, link)).isDirectory()).toBe(true);
      }
      expect(fs.readFileSync(path.join(out, B_LINK, "index.js"), "utf8")).toBe(
        "b",
      );
    },
  );

  testIfDirLinks("a pnpm-style tree stages as a portable archive", () => {
    const { staged } = synthAsset({
      path: pnpmTree(),
      type: AssetType.ARCHIVE,
      assetHashType: AssetHashType.OUTPUT,
      bundler: new DereferenceBundler(),
    });
    const zip = readZip(staged);
    expect(zip["node_modules/a"]).toMatchObject({
      kind: "symlink",
      data: ".pnpm/a@1/node_modules/a",
    });
    expect(zip[B_LINK]).toMatchObject({
      kind: "symlink",
      data: "../../b@1/node_modules/b",
    });
  });

  testIfDirLinks("a pnpm-style tree has no links under ALWAYS", () => {
    const out = bundleDirect(
      pnpmTree(),
      new DereferenceBundler({ follow: SymlinkFollow.ALWAYS }),
    );
    expect(
      Object.values(listTree(out)).some((v) => v.startsWith("link:")),
    ).toBe(false);
    expect(listTree(out)[`${B_LINK}/index.js`]).toBe("file:b");
  });

  // POSIX ignores the type argument, so only the call can show it.
  testIfSymlinks("links are created with the target's type", () => {
    const src = pnpmTree();
    symlink("index.js", path.join(src, "main.js"), "file");
    const spy = jest.spyOn(nodeFs, "symlinkSync");
    const out = bundleDirect(src);
    expect(
      spy.mock.calls.map((c) => [path.relative(out, String(c[1])), c[2]]),
    ).toEqual([
      ["main.js", "file"],
      [path.normalize(B_LINK), "dir"],
      [path.normalize("node_modules/a"), "dir"],
    ]);
  });

  testIfDirLinks("a directory link falls back to a junction on EPERM", () => {
    const src = pnpmTree();
    const out = tmpDir("bundler-dereference-direct-");
    const real = nodeFs.symlinkSync;
    const spy = jest
      .spyOn(nodeFs, "symlinkSync")
      .mockImplementation((target, p, type) => {
        if (type !== "junction") {
          throw eperm();
        }
        real(target, p, type);
      });
    onPlatform("win32", () =>
      new DereferenceBundler().bundle({ source: src, outputDir: out }),
    );
    const junctions = spy.mock.calls.filter((c) => c[2] === "junction");
    expect(junctions.map((c) => [c[0], c[1]])).toEqual([
      [
        path.join(out, "node_modules/.pnpm/b@1/node_modules/b"),
        path.join(out, B_LINK),
      ],
      [
        path.join(out, "node_modules/.pnpm/a@1/node_modules/a"),
        path.join(out, "node_modules/a"),
      ],
    ]);
    expect(fs.readFileSync(path.join(out, B_LINK, "index.js"), "utf8")).toBe(
      "b",
    );
  });

  testIfSymlinks("a file link on EPERM throws, naming the ways out", () => {
    const base = tmpDir();
    writeTree(base, {
      "real.js": "x",
      "link.js": { link: "real.js", type: "file" },
    });
    jest.spyOn(nodeFs, "symlinkSync").mockImplementation(() => {
      throw eperm();
    });
    expect(() => onPlatform("win32", () => bundleDirect(base))).toThrow(
      /cannot create the file symlink "link\.js" -> "real\.js".*Developer Mode.*SymlinkFollow\.ALWAYS/,
    );
  });

  testIfDirLinks.each<[NodeJS.Platform, string]>([
    ["linux", "EPERM"],
    ["win32", "EACCES"],
  ])(
    "a directory link failing on %s with %s is rethrown as is",
    (platform, code) => {
      const src = pnpmTree();
      const spy = jest.spyOn(nodeFs, "symlinkSync").mockImplementation(() => {
        const err: any = new Error(`${code}: symlink`);
        err.code = code;
        throw err;
      });
      expect(() => onPlatform(platform, () => bundleDirect(src))).toThrow(
        new RegExp(`^${code}: symlink$`),
      );
      expect(spy.mock.calls.map((c) => c[2])).toEqual(["dir"]);
    },
  );

  /** Stock Windows inside `bundle()` only: every non-junction link is EPERM. */
  class StockWindowsBundler extends DereferenceBundler {
    public bundle(options: BundleOptions): BundleResult {
      const real = nodeFs.symlinkSync;
      const spy = jest
        .spyOn(nodeFs, "symlinkSync")
        .mockImplementation((target, p, type) => {
          if (type !== "junction") {
            throw eperm();
          }
          real(target, p, type);
        });
      try {
        return onPlatform("win32", () => super.bundle(options));
      } finally {
        spy.mockRestore();
      }
    }
  }

  // The junction's absolute target lies in core's random build directory,
  // which the canonical hash re-expresses relative to the root.
  describe.each([AssetType.DIRECTORY, AssetType.ARCHIVE])(
    "junction fallback, %s, synthesized twice",
    (type) => {
      function hashTwice(): [string, string] {
        const base = tmpDir();
        writeTree(base, {
          "lib/u.js": "u",
          l: { link: "lib", type: "dir" },
        });
        const config = {
          path: base,
          type,
          assetHashType: AssetHashType.OUTPUT,
          bundler: new StockWindowsBundler(),
        };
        return [assetHash(config), assetHash(config)];
      }

      testIfDirLinks("has a stable canonical hash", () => {
        const [first, second] = hashTwice();
        expect(second).toEqual(first);
      });
    },
  );
});

describeIfSymlinks("an internal link whose target is not in the output", () => {
  function bundleExcluding(
    tree: Record<string, Entry>,
    ignoreStrategy: IIgnoreStrategy,
  ): () => string {
    const base = tmpDir();
    writeTree(base, tree);
    return () => bundleDirect(base, new DereferenceBundler({ ignoreStrategy }));
  }

  test("throws when the target directory is excluded", () => {
    const run = bundleExcluding(
      {
        "index.js": "x",
        "lib/util.js": "util",
        "lib-link": { link: "lib", type: "dir" },
      },
      new ExcludeIgnoreStrategy(["lib"]),
    );
    expect(run).toThrow(
      'DereferenceBundler: the symlink "lib-link" -> "lib" stays a link, but its target "lib" is not in the output',
    );
    expect(run).toThrow(
      /Exclude "lib-link" as well, stop excluding the target, or use SymlinkFollow\.ALWAYS/,
    );
  });

  test("throws when the target file is excluded", () => {
    const run = bundleExcluding(
      {
        "lib/util.js": "util",
        "util-link.js": { link: "lib/util.js", type: "file" },
      },
      new ExcludeIgnoreStrategy(["lib/util.js"]),
    );
    expect(run).toThrow(
      'the symlink "util-link.js" -> "lib/util.js" stays a link, but its target "lib/util.js"',
    );
  });

  test("throws for a two-hop chain whose final target is excluded", () => {
    const run = bundleExcluding(
      {
        "c.js": "c",
        "a.js": { link: "b.js", type: "file" },
        "b.js": { link: "c.js", type: "file" },
      },
      new ExcludeIgnoreStrategy(["c.js"]),
    );
    expect(run).toThrow(
      'the symlink "a.js" -> "b.js" stays a link, but its target "c.js"',
    );
  });

  test("passes when the target directory is only partly excluded", () => {
    const run = bundleExcluding(
      {
        "lib/util.js": "util",
        "lib/util.js.map": "map",
        "lib-link": { link: "lib", type: "dir" },
      },
      new ExcludeIgnoreStrategy(["*.map"]),
    );
    expect(listTree(run())).toEqual({
      lib: "dir",
      "lib/util.js": "file:util",
      "lib-link": "link:lib",
    });
  });

  test("passes when a negation re-includes content below the excluded target", () => {
    const keepOnly: IIgnoreStrategy = {
      pruneExcludedDirectories: false,
      ignores: ({ relativePath }) =>
        relativePath === "lib" ||
        (relativePath.startsWith("lib/") && relativePath !== "lib/keep.js"),
    };
    const run = bundleExcluding(
      {
        "lib/keep.js": "keep",
        "lib/drop.js": "drop",
        "lib-link": { link: "lib", type: "dir" },
      },
      keepOnly,
    );
    expect(listTree(run())).toEqual({
      lib: "dir",
      "lib/keep.js": "file:keep",
      "lib-link": "link:lib",
    });
  });

  test("an asset-level exclude of the target fails as a dangling link in the bundler input", () => {
    const base = tmpDir();
    writeTree(base, {
      "lib/util.js": "util",
      "util-link.js": { link: "lib/util.js", type: "file" },
    });
    expect(() =>
      synthAsset({
        path: base,
        type: AssetType.ARCHIVE,
        assetHashType: AssetHashType.OUTPUT,
        exclude: ["lib"],
        bundler: new DereferenceBundler(),
      }),
    ).toThrow(
      /dangling symlink "util-link.js" -> "lib\/util.js".*exclude the link there too or stop excluding the target/,
    );
  });
});

/**
 * A gitignore-style `node_modules/` pattern: matches a directory of that name
 * at any depth, never a file.
 */
const nodeModulesDirs: IIgnoreStrategy = {
  ignores: ({ relativePath, isDirectory }) =>
    isDirectory && relativePath.split("/").pop() === "node_modules",
};

describeIfDirLinks("ignoreStrategy on dereferenced directories", () => {
  /**
   * `node_modules` is an external directory link, `lib/node_modules` an
   * internal one, and `notes/node_modules` a plain file.
   */
  function linkedNodeModules(): string {
    const base = tmpDir();
    writeTree(base, {
      "nm/dep/index.js": "dep",
      "app/index.js": "app",
      "app/store/x.js": "x",
      "app/notes/node_modules": "a file, not a directory",
      "app/node_modules": { link: "../nm", type: "dir" },
      "app/lib/node_modules": { link: "../store", type: "dir" },
    });
    return path.join(base, "app");
  }

  test("a `node_modules/` pattern excludes a linked node_modules (EXTERNAL)", () => {
    const tree = listTree(
      bundleDirect(
        linkedNodeModules(),
        new DereferenceBundler({ ignoreStrategy: nodeModulesDirs }),
      ),
    );
    expect(tree["node_modules"]).toBeUndefined();
    expect(tree["notes/node_modules"]).toBe("file:a file, not a directory");
    // Kept as a link, it is not a directory in the output.
    expect(tree["lib/node_modules"]).toMatch(/^link:/);
  });

  test("a `node_modules/` pattern excludes a linked node_modules (ALWAYS)", () => {
    const tree = listTree(
      bundleDirect(
        linkedNodeModules(),
        new DereferenceBundler({
          follow: SymlinkFollow.ALWAYS,
          ignoreStrategy: nodeModulesDirs,
        }),
      ),
    );
    expect(tree["node_modules"]).toBeUndefined();
    expect(tree["lib/node_modules"]).toBeUndefined();
    expect(tree["notes/node_modules"]).toBe("file:a file, not a directory");
    expect(tree["store/x.js"]).toBe("file:x");
  });

  test("a negation re-includes content below an excluded linked directory", () => {
    const keepOnly: IIgnoreStrategy = {
      pruneExcludedDirectories: false,
      ignores: ({ relativePath, isDirectory }) =>
        (relativePath === "node_modules" && isDirectory) ||
        (relativePath.startsWith("node_modules/") &&
          relativePath !== "node_modules/dep" &&
          relativePath !== "node_modules/dep/index.js"),
    };
    const base = tmpDir();
    writeTree(base, {
      "nm/dep/index.js": "dep",
      "nm/other/index.js": "other",
      "app/node_modules": { link: "../nm", type: "dir" },
    });
    const tree = listTree(
      bundleDirect(
        path.join(base, "app"),
        new DereferenceBundler({
          follow: SymlinkFollow.ALWAYS,
          ignoreStrategy: keepOnly,
        }),
      ),
    );
    expect(tree).toEqual({
      node_modules: "dir",
      "node_modules/dep": "dir",
      "node_modules/dep/index.js": "file:dep",
      // Descended but emptied, as core's copySync leaves an excluded dir.
      "node_modules/other": "dir",
    });
  });

  test("dereferenced content is matched at the link's location", () => {
    const base = tmpDir();
    writeTree(base, {
      "shared/index.js": "shared",
      "shared/node_modules/dep/index.js": "dep",
      "app/index.js": "app",
      "app/shared": { link: "../shared", type: "dir" },
    });
    const seen: string[] = [];
    const record: IIgnoreStrategy = {
      ignores: ({ relativePath, isDirectory }) => {
        seen.push(`${relativePath}${isDirectory ? "/" : ""}`);
        return relativePath === "shared/node_modules";
      },
    };
    const tree = listTree(
      bundleDirect(
        path.join(base, "app"),
        new DereferenceBundler({ ignoreStrategy: record }),
      ),
    );
    expect(seen).toEqual([
      "index.js",
      "shared",
      "shared/",
      "shared/index.js",
      "shared/node_modules/",
    ]);
    expect(Object.keys(tree)).toEqual([
      "index.js",
      "shared",
      "shared/index.js",
    ]);
  });
});

// A copy that opened a FIFO would block forever, so a regression hangs here.
describeIfFifos("special files", () => {
  function withFifo(): string {
    const base = tmpDir();
    writeTree(base, {
      "index.js": "x",
      "pipe-link": { link: "pipe", type: "file" },
    });
    execFileSync("mkfifo", [path.join(base, "pipe")]);
    return base;
  }

  test("are skipped, and a kept link to one is an error (EXTERNAL)", () => {
    expect(() => bundleDirect(withFifo())).toThrow(
      'the symlink "pipe-link" -> "pipe" stays a link, but its target "pipe" is not in the output',
    );
  });

  test("are skipped, and so is a dereferenced link to one (ALWAYS)", () => {
    const out = bundleDirect(
      withFifo(),
      new DereferenceBundler({ follow: SymlinkFollow.ALWAYS }),
    );
    expect(listTree(out)).toEqual({ "index.js": "file:x" });
  });
});
