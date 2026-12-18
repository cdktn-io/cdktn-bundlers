// Copyright (c) cdktn-io
// SPDX-License-Identifier: MPL-2.0

// Real App + TerraformAsset synths, compared against each other rather than
// against golden hashes, so they hold on every platform and core release.

import * as fs from "fs";
import * as path from "path";
import {
  AssetHashType,
  AssetType,
  ExcludeIgnoreStrategy,
  IIgnoreStrategy,
} from "cdktn";
import { DereferenceBundler, SymlinkFollow } from "../dereference-bundler";
import { describeIfDirLinks, describeIfSymlinks } from "./capabilities";
import {
  cleanupTmpDirs,
  Entry,
  listTree,
  readZip,
  synthAsset,
  tmpDir,
  writeTree,
} from "./helpers";

afterEach(cleanupTmpDirs);

const MATRIX: Array<[string, boolean, AssetType]> = [
  ["canonical, DIRECTORY", true, AssetType.DIRECTORY],
  ["canonical, ARCHIVE", true, AssetType.ARCHIVE],
  ["legacy, DIRECTORY", false, AssetType.DIRECTORY],
  ["legacy, ARCHIVE", false, AssetType.ARCHIVE],
];

/** Files, an executable, nested and empty directories, CRLF content. */
const PLAIN: Record<string, Entry> = {
  "b.txt": "bravo\n",
  "a.txt": "alpha\r\nwindows-eol\r\n",
  "run.sh": "#!/bin/sh\necho hi\n",
  "sub/z.js": "module.exports = 'z';\n",
  "sub/deep/y.json": '{"y":1}\n',
  empty: { dir: true },
};

function writeAsset(
  root: string,
  tree: Record<string, Entry>,
  executable = ["run.sh"],
): void {
  writeTree(root, tree);
  for (const rel of executable) {
    fs.chmodSync(path.join(root, rel), 0o755);
  }
}

function bundled(src: string, canonical: boolean, type: AssetType) {
  return synthAsset(
    {
      path: src,
      type,
      assetHashType: AssetHashType.OUTPUT,
      bundler: new DereferenceBundler(),
    },
    canonical,
  );
}

/** Every entry of a staged artifact, comparable across two synths. */
function stagedContent(staged: string, type: AssetType) {
  if (type === AssetType.ARCHIVE) {
    return Object.values(readZip(staged)).map(
      (e) => `${e.kind} ${e.name}: ${e.data}`,
    );
  }
  return listTree(staged);
}

describe("parity: core + DereferenceBundler + OUTPUT", () => {
  /**
   * `shared/` beside the asset is linked in through a pnpm-style directory
   * link; `materialised` writes the same content in place instead.
   */
  function externalTree(base: string, materialised: boolean): string {
    const app = path.join(base, "asset");
    const shared: Record<string, Entry> = {
      "pkg/package.json": '{"name":"pkg"}\n',
      "pkg/index.js": "module.exports = 1;\n",
      "pkg/lib/util.js": "exports.u = 1;\n",
    };
    writeTree(path.join(base, "shared"), shared);
    writeAsset(app, PLAIN);
    if (materialised) {
      writeTree(
        path.join(app, "node_modules/pkg"),
        Object.fromEntries(
          Object.entries(shared).map(([k, v]) => [k.replace(/^pkg\//, ""), v]),
        ),
      );
    } else {
      writeTree(app, {
        "node_modules/pkg": { link: "../../shared/pkg", type: "dir" },
      });
    }
    return app;
  }

  describeIfDirLinks("a tree with external links", () => {
    test.each(MATRIX)(
      "%s: stages and hashes as a hand-materialised copy does",
      (_label, canonical, type) => {
        const linked = externalTree(tmpDir(), false);
        const copy = externalTree(tmpDir(), true);

        const out = bundled(linked, canonical, type);
        const ref = synthAsset({ path: copy, type }, canonical);

        expect(stagedContent(out.staged, type)).toEqual(
          stagedContent(ref.staged, type),
        );
        expect(out.assetHash).toEqual(ref.assetHash);
      },
    );

    test.each(MATRIX)(
      "%s: a change behind the link changes the hash",
      (_label, canonical, type) => {
        const base = tmpDir();
        const app = externalTree(base, false);
        const before = bundled(app, canonical, type);
        fs.appendFileSync(path.join(base, "shared/pkg/index.js"), "// v2\n");
        const after = bundled(app, canonical, type);
        expect(after.assetHash).not.toEqual(before.assetHash);
        const rel = "node_modules/pkg/index.js";
        expect(
          type === AssetType.ARCHIVE
            ? readZip(after.staged)[rel].data
            : fs.readFileSync(path.join(after.staged, rel), "utf8"),
        ).toBe("module.exports = 1;\n// v2\n");
      },
    );
  });

  describeIfSymlinks("a tree with an external file link", () => {
    test.each(MATRIX)(
      "%s: hashes as a hand-materialised copy does",
      (_label, canonical, type) => {
        const make = (materialised: boolean) => {
          const base = tmpDir();
          writeTree(base, { "shared/lib.js": "exports.v = 1;\n" });
          const app = path.join(base, "asset");
          writeAsset(app, {
            ...PLAIN,
            "lib.js": materialised
              ? "exports.v = 1;\n"
              : { link: "../shared/lib.js", type: "file" },
          });
          return app;
        };
        expect(bundled(make(false), canonical, type).assetHash).toEqual(
          synthAsset({ path: make(true), type }, canonical).assetHash,
        );
      },
    );
  });

  describe("a tree without external links: OUTPUT with the bundler equals SOURCE without it", () => {
    function expectSameHash(
      src: string,
      canonical: boolean,
      type: AssetType,
      exclude?: string[],
    ) {
      const plain = synthAsset({ path: src, type, exclude }, canonical);
      const out = synthAsset(
        {
          path: src,
          type,
          exclude,
          assetHashType: AssetHashType.OUTPUT,
          bundler: new DereferenceBundler(),
        },
        canonical,
      );
      expect(out.assetHash).toEqual(plain.assetHash);
      expect(stagedContent(out.staged, type)).toEqual(
        stagedContent(plain.staged, type),
      );
    }

    test.each(MATRIX)("%s: plain files", (_label, canonical, type) => {
      const src = tmpDir();
      writeAsset(src, PLAIN);
      expectSameHash(src, canonical, type);
    });

    describeIfSymlinks("with internal relative links", () => {
      test.each(MATRIX)("%s", (_label, canonical, type) => {
        const src = tmpDir();
        writeAsset(src, {
          ...PLAIN,
          "link-a.txt": { link: "a.txt", type: "file" },
          // Kept verbatim: the legacy hash records the raw link text.
          "link-dot.txt": { link: "./sub/../a.txt", type: "file" },
          "link-sub": { link: "sub", type: "dir" },
          "sub/up-b.txt": { link: "../b.txt", type: "file" },
        });
        expectSameHash(src, canonical, type);
      });

      // The legacy SOURCE hash records the raw `../app/lib` text, which no
      // valid output can keep, so only the canonical hashes are compared.
      test.each(MATRIX)(
        "%s: a link that climbs out of the root and back in",
        (_label, canonical, type) => {
          const src = path.join(tmpDir(), "app");
          writeAsset(src, {
            ...PLAIN,
            q: { link: "../app/sub", type: "dir" },
          });
          const plain = synthAsset({ path: src, type }, canonical);
          const out = bundled(src, canonical, type);
          expect(stagedContent(out.staged, type)).toEqual(
            stagedContent(plain.staged, type),
          );
          if (canonical) {
            expect(out.assetHash).toEqual(plain.assetHash);
          }
        },
      );
    });

    test.each(MATRIX)("%s: excludes only", (_label, canonical, type) => {
      const src = tmpDir();
      writeAsset(src, {
        ...PLAIN,
        "debug.log": "noise\n",
        "tmp/cache.bin": "cache\n",
      });
      expectSameHash(src, canonical, type, ["*.log", "tmp"]);
    });

    test.each([true, false])("single file (canonical: %s)", (canonical) => {
      const base = tmpDir();
      writeTree(base, { "handler.py": "def handler(e, c):\n    return 1\n" });
      const src = path.join(base, "handler.py");
      const plain = synthAsset({ path: src, type: AssetType.FILE }, canonical);
      const out = synthAsset(
        {
          path: src,
          type: AssetType.FILE,
          assetHashType: AssetHashType.OUTPUT,
          bundler: new DereferenceBundler(),
        },
        canonical,
      );
      expect(out.assetHash).toEqual(plain.assetHash);
      expect(fs.readFileSync(out.staged, "utf8")).toBe(
        fs.readFileSync(plain.staged, "utf8"),
      );
    });
  });
});

// Expected listings were taken from AWS CDK's copyDirectory (v2.186.0, as
// vendored by TerraConstructs/base) run on the same fixture.
describeIfDirLinks("parity with AWS CDK copyDirectory excludes", () => {
  function fixture(): string {
    const base = tmpDir();
    writeTree(base, {
      "shared/index.js": "s",
      "shared/a.map": "m",
      "shared/node_modules/dep/i.js": "d",
      "nm/x/y.js": "y",
      "app/index.js": "a",
      "app/lib/u.js": "u",
      "app/shared": { link: "../shared", type: "dir" },
      "app/lib-link": { link: "lib", type: "dir" },
      "app/node_modules": { link: "../nm", type: "dir" },
    });
    return path.join(base, "app");
  }

  /** CDK's default glob mode matches a slash-free pattern on the basename. */
  const basename = (name: string): IIgnoreStrategy => ({
    ignores: ({ relativePath }) => relativePath.split("/").pop() === name,
  });

  function shape(out: string): string[] {
    return Object.entries(listTree(out)).map(([k, v]) =>
      v === "dir" ? `${k}/` : v.startsWith("link:") ? `${k}@` : k,
    );
  }

  function bundleTo(follow: SymlinkFollow, ignoreStrategy: IIgnoreStrategy) {
    const outputDir = tmpDir();
    new DereferenceBundler({ follow, ignoreStrategy }).bundle({
      source: fixture(),
      outputDir,
    });
    return shape(outputDir);
  }

  test("EXTERNAL, `node_modules`", () => {
    expect(bundleTo(SymlinkFollow.EXTERNAL, basename("node_modules"))).toEqual([
      "index.js",
      "lib/",
      "lib/u.js",
      "lib-link@",
      "shared/",
      "shared/a.map",
      "shared/index.js",
    ]);
  });

  test("ALWAYS, `node_modules`", () => {
    expect(bundleTo(SymlinkFollow.ALWAYS, basename("node_modules"))).toEqual([
      "index.js",
      "lib/",
      "lib/u.js",
      "lib-link/",
      "lib-link/u.js",
      "shared/",
      "shared/a.map",
      "shared/index.js",
    ]);
  });

  test("ALWAYS, anchored `shared/node_modules`", () => {
    expect(
      bundleTo(
        SymlinkFollow.ALWAYS,
        new ExcludeIgnoreStrategy(["shared/node_modules"]),
      ),
    ).toEqual([
      "index.js",
      "lib/",
      "lib/u.js",
      "lib-link/",
      "lib-link/u.js",
      "node_modules/",
      "node_modules/x/",
      "node_modules/x/y.js",
      "shared/",
      "shared/a.map",
      "shared/index.js",
    ]);
  });
});
