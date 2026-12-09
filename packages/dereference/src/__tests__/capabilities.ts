// Copyright (c) cdktn-io
// SPDX-License-Identifier: MPL-2.0

// Probed rather than derived from `process.platform`, as in cdktn core's
// test/helper/capabilities.ts, so Windows with Developer Mode gets coverage.

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

function probe(fn: (dir: string) => void): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundler-deref-probe-"));
  try {
    fn(dir);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether this process can create a file symlink. On Windows this needs
 * Developer Mode or an elevated shell.
 */
export const canCreateSymlinks: boolean = probe((dir) => {
  fs.writeFileSync(path.join(dir, "target"), "");
  fs.symlinkSync("target", path.join(dir, "link"), "file");
});

/**
 * Whether this process can link a directory: a symlink, or on Windows a
 * junction, which needs no privilege (what pnpm and npm workspaces use).
 */
export const canLinkDirectories: boolean = probe((dir) => {
  fs.mkdirSync(path.join(dir, "target"));
  const link = path.join(dir, "link");
  try {
    fs.symlinkSync("target", link, "dir");
  } catch {
    fs.symlinkSync(path.join(dir, "target"), link, "junction");
  }
});

/** Whether `chmod` sets POSIX permission bits (not on Windows). */
export const hasPosixPermissions: boolean = process.platform !== "win32";

export const testIfSymlinks = canCreateSymlinks ? test : test.skip;
export const describeIfSymlinks = canCreateSymlinks ? describe : describe.skip;
export const testIfDirLinks = canLinkDirectories ? test : test.skip;
export const describeIfDirLinks = canLinkDirectories ? describe : describe.skip;
export const testIfSymlinksAndPosix =
  canCreateSymlinks && hasPosixPermissions ? test : test.skip;

/** Whether `mkfifo` can make a FIFO here (POSIX hosts). */
export const canMakeFifos: boolean = probe((dir) => {
  execFileSync("mkfifo", [path.join(dir, "fifo")], { stdio: "ignore" });
});

export const describeIfFifos =
  canMakeFifos && canCreateSymlinks ? describe : describe.skip;
