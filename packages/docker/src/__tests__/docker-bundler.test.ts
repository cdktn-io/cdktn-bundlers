// Copyright (c) cdktn-io
// SPDX-License-Identifier: MPL-2.0

import * as child_process from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BundleOutputType } from "cdktn";
import {
  BUNDLING_INPUT_DIR,
  BUNDLING_OUTPUT_DIR,
  BundlingFileAccess,
  DockerBundler,
} from "../docker-bundler";
import { DockerImage } from "../bundling";
import { bindMountSpec, dockerExec, redactArgs } from "../docker";

jest.mock("child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-bundler-test-"));
const src = path.join(root, "src");
const out = path.join(root, "out");
fs.mkdirSync(src);
fs.mkdirSync(out);

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const spawnSyncMock = child_process.spawnSync as unknown as jest.Mock;

function mockSpawn(): jest.Mock {
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue({ status: 0, signal: null, stdout: "" } as any);
  return spawnSyncMock;
}

/** The docker argv of every invocation captured by the mock. */
function invocations(mock: jest.Mock): string[][] {
  return mock.mock.calls.map((call) => call[1] as string[]);
}

describe("DockerBundler bind mount", () => {
  afterEach(() => jest.restoreAllMocks());

  test("runs the image with source and output bind-mounted", () => {
    const spy = mockSpawn();
    const bundler = new DockerBundler({
      image: "alpine",
      command: ["sh", "-c", "build"],
      user: "1000:1000",
    });

    const result = bundler.bundle({ source: src, outputDir: out });

    expect(result.outputType).toBe(BundleOutputType.DIRECTORY);
    expect(result.path).toBe(out);
    const args = invocations(spy)[0];
    expect(args).toContain("run");
    expect(args).toContain("--rm");
    expect(args).toContain(
      `type=bind,source=${path.resolve(src)},target=${BUNDLING_INPUT_DIR},readonly`,
    );
    expect(args).toContain(
      `type=bind,source=${path.resolve(out)},target=${BUNDLING_OUTPUT_DIR}`,
    );
    expect(args).toContain("alpine");
    expect(args.slice(-3)).toEqual(["sh", "-c", "build"]);
  });

  // `process.getuid`/`getgid` only exist on POSIX; they are not present at
  // all on Windows, so `jest.spyOn` (which requires the property to exist)
  // cannot stub them there.
  (process.platform === "win32" ? test.skip : test)(
    "defaults the user to the host uid:gid",
    () => {
      const spy = mockSpawn();
      jest.spyOn(process, "getuid").mockReturnValue(501);
      jest.spyOn(process, "getgid").mockReturnValue(20);

      new DockerBundler({ image: "alpine", command: ["build"] }).bundle({
        source: src,
        outputDir: out,
      });

      const args = invocations(spy)[0];
      const userIdx = args.indexOf("-u");
      expect(args[userIdx + 1]).toBe("501:20");
    },
  );

  test("passes environment, network, platform and security options", () => {
    const spy = mockSpawn();
    new DockerBundler({
      image: "node:20",
      command: ["build"],
      environment: { NODE_ENV: "production" },
      network: "host",
      platform: "linux/amd64",
      securityOpt: "no-new-privileges",
    }).bundle({ source: src, outputDir: out });

    const args = invocations(spy)[0];
    expect(args).toContain("NODE_ENV=production");
    expect(args).toContain("--network");
    expect(args).toContain("host");
    expect(args).toContain("--platform");
    expect(args).toContain("linux/amd64");
    expect(args).toContain("--security-opt");
    expect(args).toContain("no-new-privileges");
  });

  test("throws when docker exits non-zero", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({
      status: 1,
      signal: null,
      stderr: "boom",
    } as any);

    expect(() =>
      new DockerBundler({ image: "alpine", command: ["build"] }).bundle({
        source: src,
        outputDir: out,
      }),
    ).toThrow(/exited with status 1/);
  });
});

describe("DockerBundler volume copy", () => {
  afterEach(() => jest.restoreAllMocks());

  test("creates volumes, copies in and out, and cleans up", () => {
    const spy = mockSpawn();
    const bundler = new DockerBundler({
      image: "alpine",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    });

    const result = bundler.bundle({ source: src, outputDir: out });

    expect(result.outputType).toBe(BundleOutputType.DIRECTORY);
    expect(result.path).toBe(out);
    const calls = invocations(spy);
    const flat = calls.map((c) => c.join(" "));
    // The helper container reuses the build image, so no second image is pulled.
    const helperRun = calls.find((c) => c.includes("--name"));
    expect(helperRun).toContain("alpine");
    expect(flat.join("\n")).not.toContain("public.ecr.aws");
    expect(flat.some((c) => c.startsWith("volume create assetInput"))).toBe(
      true,
    );
    expect(flat.some((c) => c.startsWith("volume create assetOutput"))).toBe(
      true,
    );
    expect(flat.some((c) => c.startsWith(`cp ${src}/.`))).toBe(true);
    expect(flat.some((c) => c.includes(`/asset-output/. ${out}`))).toBe(true);
    expect(flat.some((c) => c.startsWith("volume rm assetInput"))).toBe(true);
    expect(flat.some((c) => c.startsWith("volume rm assetOutput"))).toBe(true);
  });

  test("cleans up even when the build fails", () => {
    let call = 0;
    spawnSyncMock.mockReset();
    const spy = spawnSyncMock.mockImplementation((_bin: any, args: any) => {
      call += 1;
      // Fail on the build container run (the invocation carrying the image).
      if ((args as string[]).includes("alpine") && call > 4) {
        return { status: 7, signal: null, stderr: "build failed" } as any;
      }
      return { status: 0, signal: null, stdout: "" } as any;
    });

    const bundler = new DockerBundler({
      image: "alpine",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    });

    expect(() => bundler.bundle({ source: src, outputDir: out })).toThrow();

    const flat = invocations(spy).map((c) => c.join(" "));
    expect(flat.some((c) => c.startsWith("volume rm assetInput"))).toBe(true);
    expect(flat.some((c) => c.startsWith("volume rm assetOutput"))).toBe(true);
  });
});

describe("DockerBundler volume copy helper image", () => {
  afterEach(() => jest.restoreAllMocks());

  test("defaults the helper container to the build image", () => {
    const spy = mockSpawn();
    new DockerBundler({
      image: "node:20",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    }).bundle({ source: src, outputDir: out });

    const helperRun = invocations(spy).find((c) => c.includes("--name"));
    expect(helperRun).toContain("node:20");
  });

  test("uses an explicit helper image when given", () => {
    const spy = mockSpawn();
    new DockerBundler({
      image: "myregistry.example.com/build:1",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
      volumeCopyHelperImage: "myregistry.example.com/busybox:1",
    }).bundle({ source: src, outputDir: out });

    const helperRun = invocations(spy).find((c) => c.includes("--name"));
    expect(helperRun).toContain("myregistry.example.com/busybox:1");
  });
});

describe("DockerBundler bundlerKey", () => {
  test("changes with image, command and file access", () => {
    const base = new DockerBundler({ image: "alpine", command: ["build"] });
    const otherImage = new DockerBundler({ image: "node", command: ["build"] });
    const otherCmd = new DockerBundler({ image: "alpine", command: ["make"] });
    const otherAccess = new DockerBundler({
      image: "alpine",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    });

    expect(base.bundlerKey).not.toBe(otherImage.bundlerKey);
    expect(base.bundlerKey).not.toBe(otherCmd.bundlerKey);
    expect(base.bundlerKey).not.toBe(otherAccess.bundlerKey);
  });

  test("changes when the helper image is overridden", () => {
    const base = new DockerBundler({
      image: "alpine",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    });
    const withHelper = new DockerBundler({
      image: "alpine",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
      volumeCopyHelperImage: "busybox",
    });

    expect(base.bundlerKey).not.toBe(withHelper.bundlerKey);
  });
});

describe("DockerImage", () => {
  afterEach(() => jest.restoreAllMocks());

  test("fromRegistry keeps the reference", () => {
    expect(DockerImage.fromRegistry("node:20").image).toBe("node:20");
  });

  test("run builds the expected argv order", () => {
    const spy = mockSpawn();
    DockerImage.fromRegistry("alpine").run({
      command: ["echo", "hi"],
      user: "1:1",
      workingDirectory: "/work",
      volumes: [{ hostPath: "/h", containerPath: "/c" }],
    });

    const args = invocations(spy)[0];
    expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
    expect(args).toContain(`type=bind,source=${path.resolve("/h")},target=/c`);
    expect(args[args.indexOf("-w") + 1]).toBe("/work");
    expect(args.slice(-3)).toEqual(["alpine", "echo", "hi"]);
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.CDK_DOCKER;
});

describe("dockerExec", () => {
  test("forwards stdout to stderr by default", () => {
    mockSpawn();
    dockerExec(["info"]);
    expect(spawnSyncMock.mock.calls[0][2].stdio).toEqual([
      "ignore",
      2,
      "inherit",
    ]);
  });

  test("captures stdout on request", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ status: 0, signal: null, stdout: "out" });
    const result = dockerExec(["info"], { captureStdout: true });
    expect(result).toEqual({ status: 0, stdout: "out" });
    expect(spawnSyncMock.mock.calls[0][2].stdio[1]).toBe("pipe");
  });

  test("honours CDK_DOCKER", () => {
    mockSpawn();
    process.env.CDK_DOCKER = "podman";
    dockerExec(["info"]);
    expect(spawnSyncMock.mock.calls[0][0]).toBe("podman");
  });

  test("rethrows spawn errors", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ error: new Error("ENOENT") });
    expect(() => dockerExec(["info"])).toThrow("ENOENT");
  });

  test("reports the signal when the process is killed", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ status: null, signal: "SIGKILL" });
    expect(() => dockerExec(["info"])).toThrow(/signal SIGKILL/);
  });

  test("handles a missing stdout and status", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ status: 0 });
    expect(dockerExec(["info"]).stdout).toBe("");
  });

  test("redacts environment and build-arg values in errors", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ status: 2, signal: null });
    let message = "";
    try {
      dockerExec([
        "run",
        "-e",
        "TOKEN=s3cret",
        "--build-arg",
        "PW=hunter2",
        "img",
      ]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("TOKEN=***");
    expect(message).toContain("PW=***");
    expect(message).not.toContain("s3cret");
    expect(message).not.toContain("hunter2");
  });

  test("redactArgs keeps flag values without an equals sign", () => {
    expect(redactArgs(["-e", "NOVALUE", "x=y"])).toEqual([
      "-e",
      "NOVALUE",
      "x=y",
    ]);
  });
});

describe("entrypoint handling", () => {
  test("bind mount sends only the first element to --entrypoint", () => {
    mockSpawn();
    new DockerBundler({
      image: "img",
      command: ["build"],
      entrypoint: ["sh", "-c"],
    }).bundle({ source: src, outputDir: out });
    const args = invocations(spawnSyncMock)[0];
    expect(args[args.indexOf("--entrypoint") + 1]).toBe("sh");
    expect(args.slice(-3)).toEqual(["img", "-c", "build"]);
  });

  test("volume copy sends only the first element to --entrypoint", () => {
    mockSpawn();
    new DockerBundler({
      image: "img",
      command: ["build"],
      entrypoint: ["sh", "-c"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    }).bundle({ source: src, outputDir: out });
    const build = invocations(spawnSyncMock)
      .filter((a) => a.some((x) => x.startsWith("type=volume")))
      .pop()!;
    expect(build[build.indexOf("--entrypoint") + 1]).toBe("sh");
    expect(build.slice(-3)).toEqual(["img", "-c", "build"]);
  });

  test("an empty entrypoint adds no flag", () => {
    mockSpawn();
    DockerImage.fromRegistry("img").run({ entrypoint: [], command: ["x"] });
    expect(invocations(spawnSyncMock)[0]).not.toContain("--entrypoint");
  });
});

describe("run flags", () => {
  test("mounts the volumes directly and defaults the working directory", () => {
    mockSpawn();
    new DockerBundler({
      image: "img",
      command: ["build"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    }).bundle({ source: src, outputDir: out });
    const build = invocations(spawnSyncMock)
      .filter((a) => a.some((x) => x.startsWith("type=volume")))
      .pop()!;
    const mounts = build.filter((x) => x.startsWith("type=volume"));
    expect(mounts[0]).toMatch(
      /^type=volume,source=assetInput\w+,target=\/asset-input,readonly$/,
    );
    expect(mounts[1]).toMatch(
      /^type=volume,source=assetOutput\w+,target=\/asset-output$/,
    );
    expect(build).not.toContain("--volumes-from");
    expect(build[build.indexOf("-w") + 1]).toBe("/asset-input");
  });

  test("uses an explicit working directory", () => {
    mockSpawn();
    new DockerBundler({
      image: "img",
      command: ["build"],
      workingDirectory: "/work",
    }).bundle({ source: src, outputDir: out });
    const args = invocations(spawnSyncMock)[0];
    expect(args[args.indexOf("-w") + 1]).toBe("/work");
  });

  test("falls back to 1000:1000 without getuid", () => {
    mockSpawn();
    const original = { uid: process.getuid, gid: process.getgid };
    (process as any).getuid = undefined;
    (process as any).getgid = undefined;
    try {
      new DockerBundler({ image: "img", command: ["b"] }).bundle({
        source: src,
        outputDir: out,
      });
    } finally {
      process.getuid = original.uid;
      process.getgid = original.gid;
    }
    const args = invocations(spawnSyncMock)[0];
    expect(args[args.indexOf("-u") + 1]).toBe("1000:1000");
  });
});

describe("volume copy robustness", () => {
  const props = {
    image: "img",
    command: ["b"],
    bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
  };

  test("removes the first volume when the second creation fails", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockImplementation((_b: string, args: string[]) => {
      if (
        args[0] === "volume" &&
        args[1] === "create" &&
        args[2].startsWith("assetOutput")
      ) {
        return { status: 1, signal: null };
      }
      return { status: 0, signal: null };
    });
    expect(() =>
      new DockerBundler(props).bundle({ source: src, outputDir: out }),
    ).toThrow(/status 1/);
    const flat = invocations(spawnSyncMock).map((a) => a.join(" "));
    expect(flat.some((c) => c.startsWith("volume rm assetInput"))).toBe(true);
  });

  test("runs the helper with --entrypoint sh and -c", () => {
    mockSpawn();
    new DockerBundler(props).bundle({ source: src, outputDir: out });
    const helper = invocations(spawnSyncMock).find((a) =>
      a.includes("--name"),
    )!;
    const idx = helper.indexOf("img");
    expect(helper[helper.indexOf("--entrypoint") + 1]).toBe("sh");
    expect(helper[idx + 1]).toBe("-c");
  });

  test("rejects unsafe user values", () => {
    mockSpawn();
    expect(() =>
      new DockerBundler({ ...props, user: "root; rm -rf /" }).bundle({
        source: src,
        outputDir: out,
      }),
    ).toThrow(/Invalid user/);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  test("accepts uid:gid and names", () => {
    mockSpawn();
    new DockerBundler({ ...props, user: "app.user:grp-1" }).bundle({
      source: src,
      outputDir: out,
    });
    expect(spawnSyncMock).toHaveBeenCalled();
  });
});

describe("bundlerKey", () => {
  const base = { image: "img", command: ["b"] };

  test("is stable for identical props", () => {
    const props = {
      ...base,
      entrypoint: ["sh"],
      workingDirectory: "/w",
      platform: "linux/arm64",
      user: "1:1",
    };
    expect(new DockerBundler(props).bundlerKey).toBe(
      new DockerBundler({ ...props }).bundlerKey,
    );
  });

  test.each([
    ["entrypoint", { entrypoint: ["sh"] }],
    ["workingDirectory", { workingDirectory: "/w" }],
    ["platform", { platform: "linux/arm64" }],
    ["user", { user: "1:1" }],
    ["environment", { environment: { A: "1" } }],
    ["network", { network: "host" }],
    ["securityOpt", { securityOpt: "no-new-privileges" }],
  ])("differs when %s differs", (_name, extra) => {
    expect(new DockerBundler({ ...base, ...extra }).bundlerKey).not.toBe(
      new DockerBundler(base).bundlerKey,
    );
  });

  test("differs between entrypoint values", () => {
    expect(
      new DockerBundler({ ...base, entrypoint: ["a"] }).bundlerKey,
    ).not.toBe(new DockerBundler({ ...base, entrypoint: ["b"] }).bundlerKey);
  });
});

describe("volume copy helper container", () => {
  afterEach(() => jest.restoreAllMocks());
  const props = {
    image: "img",
    command: ["b"],
    user: "1000:1000",
    bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
  };
  const helperOf = () =>
    invocations(spawnSyncMock).find((a) => a.includes("--name"))!;

  test("runs as root so chown works on non-root images", () => {
    mockSpawn();
    new DockerBundler(props).bundle({ source: src, outputDir: out });
    const helper = helperOf();
    expect(helper[helper.indexOf("-u") + 1]).toBe("0");
    expect(helper.indexOf("-u")).toBeLessThan(helper.indexOf("img"));
  });

  test("applies platform, network and securityOpt", () => {
    mockSpawn();
    new DockerBundler({
      ...props,
      platform: "linux/arm64",
      network: "host",
      securityOpt: "no-new-privileges",
    }).bundle({ source: src, outputDir: out });
    const helper = helperOf();
    expect(helper[helper.indexOf("--platform") + 1]).toBe("linux/arm64");
    expect(helper[helper.indexOf("--network") + 1]).toBe("host");
    expect(helper[helper.indexOf("--security-opt") + 1]).toBe(
      "no-new-privileges",
    );
  });

  test("omits optional flags when unset", () => {
    mockSpawn();
    new DockerBundler(props).bundle({ source: src, outputDir: out });
    const helper = helperOf();
    expect(helper).not.toContain("--platform");
    expect(helper).not.toContain("--network");
    expect(helper).not.toContain("--security-opt");
  });

  test("copies from an absolute source path", () => {
    mockSpawn();
    new DockerBundler(props).bundle({
      source: path.relative(process.cwd(), src),
      outputDir: path.relative(process.cwd(), out),
    });
    const copies = invocations(spawnSyncMock).filter((a) => a[0] === "cp");
    expect(copies[0][1]).toBe(`${path.resolve(src)}/.`);
    expect(copies[1][2]).toBe(path.resolve(out));
  });

  test("cleans up after the build container fails", () => {
    spawnSyncMock.mockReset();
    let runs = 0;
    spawnSyncMock.mockImplementation((_b: string, args: string[]) => {
      if (args[0] === "run" && ++runs === 2) {
        return { status: 1, signal: null };
      }
      return { status: 0, signal: null };
    });
    expect(() =>
      new DockerBundler(props).bundle({ source: src, outputDir: out }),
    ).toThrow(/status 1/);
    const flat = invocations(spawnSyncMock).map((a) => a.join(" "));
    expect(flat.some((c) => c.startsWith("rm -f copyContainer"))).toBe(true);
    expect(flat.some((c) => c.startsWith("volume rm assetInput"))).toBe(true);
    expect(flat.some((c) => c.startsWith("volume rm assetOutput"))).toBe(true);
  });
});

describe("bindMountSpec", () => {
  test("keeps ':' in Windows-style paths in one field", () => {
    const spec = bindMountSpec({
      hostPath: "C:\\work\\src",
      containerPath: "/c",
    });
    expect(spec).toBe(
      `type=bind,source=${path.resolve("C:\\work\\src")},target=/c`,
    );
  });

  test("quotes fields that contain ',' or '\"'", () => {
    const spec = bindMountSpec({ hostPath: '/a,b/"c"', containerPath: "/c" });
    const resolved = path.resolve('/a,b/"c"').replace(/"/g, '""');
    expect(spec).toBe(`type=bind,"source=${resolved}",target=/c`);
  });

  test("resolves relative host paths to absolute", () => {
    expect(bindMountSpec({ hostPath: "rel", containerPath: "/c" })).toBe(
      `type=bind,source=${path.resolve("rel")},target=/c`,
    );
  });
});

describe("DockerBundlerProps.image", () => {
  test("is run as a registry reference", () => {
    const spy = mockSpawn();
    new DockerBundler({ image: "node:20", command: ["b"], user: "1:1" }).bundle(
      {
        source: src,
        outputDir: out,
      },
    );
    expect(invocations(spy)[0]).toContain("node:20");
    expect(invocations(spy).some((a) => a[0] === "build")).toBe(false);
  });
});

describe("low-severity hardening", () => {
  test("helper image does not change the key under BIND_MOUNT", () => {
    const base = new DockerBundler({ image: "alpine", command: ["b"] });
    const withHelper = new DockerBundler({
      image: "alpine",
      command: ["b"],
      volumeCopyHelperImage: "busybox",
    });
    expect(base.bundlerKey).toBe(withHelper.bundlerKey);
  });

  test("rejects a user that starts with a dash", () => {
    mockSpawn();
    expect(() =>
      new DockerBundler({
        image: "img",
        command: ["b"],
        user: "--dereference",
        bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
      }).bundle({ source: src, outputDir: out }),
    ).toThrow(/Invalid user/);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  test("rejects image references that start with a dash", () => {
    expect(() => new DockerBundler({ image: "-v", command: ["b"] })).toThrow(
      /Invalid image/,
    );
    expect(
      () =>
        new DockerBundler({
          image: "img",
          command: ["b"],
          volumeCopyHelperImage: "--privileged",
        }),
    ).toThrow(/Invalid image/);
    expect(() => DockerImage.fromRegistry("-x").run()).toThrow(/Invalid image/);
  });

  test("redactArgs covers --env, combined forms, --secret, --ssh and --cache-to", () => {
    expect(
      redactArgs([
        "--env",
        "A=1",
        "-e=B=2",
        "--env=C=3",
        "--build-arg=D=4",
        "--secret",
        "id=t,src=/p",
        "--ssh",
        "default=/k",
        "--cache-to",
        "type=registry,token=x",
        "--secret=id=u",
        "img",
      ]),
    ).toEqual([
      "--env",
      "A=***",
      "-e=B=***",
      "--env=C=***",
      "--build-arg=D=***",
      "--secret",
      "***",
      "--ssh",
      "***",
      "--cache-to",
      "***",
      "--secret=***",
      "img",
    ]);
  });

  test("dockerExec raises the stdout buffer limit", () => {
    mockSpawn();
    dockerExec(["info"], { captureStdout: true });
    expect(spawnSyncMock.mock.calls[0][2].maxBuffer).toBeGreaterThan(
      1024 * 1024,
    );
  });

  test.each(["ENOENT", "EACCES"])(
    "bundle declines when docker fails to spawn with %s",
    (code) => {
      spawnSyncMock.mockReset();
      spawnSyncMock.mockReturnValue({
        error: Object.assign(new Error(`spawn docker ${code}`), { code }),
      });
      const result = new DockerBundler({
        image: "img",
        command: ["b"],
      }).bundle({ source: src, outputDir: out });
      expect(result.isDeclined).toBe(true);
    },
  );

  test("bundle still throws on other spawn errors", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ error: new Error("boom") });
    expect(() =>
      new DockerBundler({ image: "img", command: ["b"] }).bundle({
        source: src,
        outputDir: out,
      }),
    ).toThrow(/boom/);
  });

  test("volume copy declines when docker is missing", () => {
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({
      error: Object.assign(new Error("spawn docker ENOENT"), {
        code: "ENOENT",
      }),
    });
    const result = new DockerBundler({
      image: "img",
      command: ["b"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    }).bundle({ source: src, outputDir: out });
    expect(result.isDeclined).toBe(true);
  });
});

describe("read-only input", () => {
  afterEach(() => jest.restoreAllMocks());

  test("mounts the input read-only and the output read-write", () => {
    const spy = mockSpawn();
    new DockerBundler({ image: "img", command: ["b"], user: "1:1" }).bundle({
      source: src,
      outputDir: out,
    });
    const mounts = invocations(spy)[0].filter(
      (_, i, a) => a[i - 1] === "--mount",
    );
    expect(mounts).toHaveLength(2);
    expect(mounts[0]).toMatch(/,readonly$/);
    expect(mounts[1]).not.toMatch(/readonly/);
  });

  test("bindMountSpec appends readonly only when requested", () => {
    expect(
      bindMountSpec({ hostPath: "/a", containerPath: "/c", readOnly: true }),
    ).toBe(`type=bind,source=${path.resolve("/a")},target=/c,readonly`);
    expect(
      bindMountSpec({ hostPath: "/a", containerPath: "/c", readOnly: false }),
    ).not.toContain("readonly");
  });
});

describe("source and output types", () => {
  afterEach(() => jest.restoreAllMocks());

  test("rejects a file source before running docker", () => {
    mockSpawn();
    const file = path.join(root, "file.txt");
    fs.writeFileSync(file, "x");
    expect(() =>
      new DockerBundler({ image: "img", command: ["b"] }).bundle({
        source: file,
        outputDir: out,
      }),
    ).toThrow(/only directory sources/);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  test("FILE returns the single output file as a file result", () => {
    mockSpawn();
    const dir = fs.mkdtempSync(path.join(root, "single-"));
    fs.writeFileSync(path.join(dir, "bundle.zip"), "x");
    const result = new DockerBundler({
      image: "img",
      command: ["b"],
      outputType: BundleOutputType.FILE,
      outputFileName: "bundle.zip",
    }).bundle({ source: src, outputDir: dir });
    expect(result.outputType).toBe(BundleOutputType.FILE);
    expect(result.path).toBe(path.join(dir, "bundle.zip"));
  });

  test("outputFileName defaults the output type to FILE", () => {
    mockSpawn();
    const dir = fs.mkdtempSync(path.join(root, "named-"));
    fs.writeFileSync(path.join(dir, "bundle.zip"), "x");
    const result = new DockerBundler({
      image: "img",
      command: ["b"],
      outputFileName: "bundle.zip",
    }).bundle({ source: src, outputDir: dir });
    expect(result.outputType).toBe(BundleOutputType.FILE);
  });

  test("an explicit outputType wins over outputFileName", () => {
    mockSpawn();
    const dir = fs.mkdtempSync(path.join(root, "explicit-"));
    const result = new DockerBundler({
      image: "img",
      command: ["b"],
      outputFileName: "bundle.zip",
      outputType: BundleOutputType.DIRECTORY,
    }).bundle({ source: src, outputDir: dir });
    expect(result.outputType).toBe(BundleOutputType.DIRECTORY);
  });

  test("DIRECTORY is the default and keeps a lone file as a directory", () => {
    mockSpawn();
    const dir = fs.mkdtempSync(path.join(root, "tree-"));
    fs.writeFileSync(path.join(dir, "a.txt"), "x");
    const result = new DockerBundler({
      image: "img",
      command: ["b"],
    }).bundle({ source: src, outputDir: dir });
    expect(result.outputType).toBe(BundleOutputType.DIRECTORY);
    expect(result.path).toBe(dir);
  });

  test("FILE requires exactly one file", () => {
    mockSpawn();
    const dir = fs.mkdtempSync(path.join(root, "empty-"));
    expect(() =>
      new DockerBundler({
        image: "img",
        command: ["b"],
        outputType: BundleOutputType.FILE,
      }).bundle({ source: src, outputDir: dir }),
    ).toThrow(/exactly one file/);
  });

  test("exposes outputFileName", () => {
    expect(
      new DockerBundler({ image: "i", command: ["b"], outputFileName: "x.zip" })
        .outputFileName,
    ).toBe("x.zip");
  });
});

describe("bundlerKey collisions", () => {
  test("an environment variable named helper does not equal a helper image", () => {
    const common = {
      image: "img",
      command: ["b"],
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    };
    const viaEnv = new DockerBundler({
      ...common,
      environment: { helper: "busybox" },
    });
    const viaImage = new DockerBundler({
      ...common,
      volumeCopyHelperImage: "busybox",
    });
    expect(viaEnv.bundlerKey).not.toBe(viaImage.bundlerKey);
  });

  test("differs when outputType differs", () => {
    const base = { image: "img", command: ["b"] };
    expect(new DockerBundler(base).bundlerKey).not.toBe(
      new DockerBundler({ ...base, outputType: BundleOutputType.FILE })
        .bundlerKey,
    );
  });
});

describe("volume copy ownership", () => {
  afterEach(() => jest.restoreAllMocks());

  test("does not chown the read-only input tree", () => {
    const spy = mockSpawn();
    new DockerBundler({
      image: "img",
      command: ["b"],
      user: "1000:1000",
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
    }).bundle({ source: src, outputDir: out });
    const chowns = invocations(spy).filter((a) =>
      a.some((x) => x.includes("chown")),
    );
    expect(chowns).toHaveLength(1);
    expect(chowns[0].join(" ")).not.toContain(
      "chown -R 1000:1000 /asset-input",
    );
  });
});

describe("named volume mounts", () => {
  test("quote commas and quotes in the container path", () => {
    mockSpawn();
    DockerImage.fromRegistry("img").run({
      namedVolumes: [{ name: "v", containerPath: "/a,b", readOnly: true }],
    });
    expect(invocations(spawnSyncMock)[0]).toContain(
      'type=volume,source=v,"target=/a,b",readonly',
    );
  });
});

describe("extra volumes and volumesFrom", () => {
  afterEach(() => jest.restoreAllMocks());

  const extra = {
    volumes: [
      { hostPath: "/host/cache", containerPath: "/cache" },
      { hostPath: "/host/tools", containerPath: "/tools", readOnly: true },
    ],
    volumesFrom: ["sidecar", "other"],
  };

  test("bind mount passes extra mounts and --volumes-from to the build container", () => {
    const spy = mockSpawn();
    new DockerBundler({
      image: "alpine",
      command: ["build"],
      user: "1:1",
      ...extra,
    }).bundle({ source: src, outputDir: out });

    const args = invocations(spy)[0];
    const mounts = args.flatMap((a, i) =>
      args[i - 1] === "--mount" ? [a] : [],
    );
    expect(mounts).toEqual([
      `type=bind,source=${path.resolve(src)},target=/asset-input,readonly`,
      `type=bind,source=${path.resolve(out)},target=/asset-output`,
      `type=bind,source=${path.resolve("/host/cache")},target=/cache`,
      `type=bind,source=${path.resolve("/host/tools")},target=/tools,readonly`,
    ]);
    const from = args.flatMap((a, i) =>
      args[i - 1] === "--volumes-from" ? [a] : [],
    );
    expect(from).toEqual(["sidecar", "other"]);
    expect(args.indexOf("--volumes-from")).toBeLessThan(args.indexOf("alpine"));
  });

  test("volume copy applies them to the build container only, not the helper", () => {
    const spy = mockSpawn();
    new DockerBundler({
      image: "alpine",
      command: ["build"],
      user: "1:1",
      bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
      ...extra,
    }).bundle({ source: src, outputDir: out });

    const runs = invocations(spy).filter((c) => c[0] === "run");
    const helper = runs.find((c) => c.includes("--name"))!;
    const build = runs.find((c) => !c.includes("--name"))!;
    expect(helper.join(" ")).not.toContain("--volumes-from");
    expect(helper.join(" ")).not.toContain("/host/cache");
    const buildMounts = build.filter((_, i) => build[i - 1] === "--mount");
    expect(buildMounts).toHaveLength(4);
    expect(buildMounts).toEqual(
      expect.arrayContaining([
        `type=bind,source=${path.resolve("/host/cache")},target=/cache`,
        `type=bind,source=${path.resolve("/host/tools")},target=/tools,readonly`,
      ]),
    );
    expect(build.filter((_, i) => build[i - 1] === "--volumes-from")).toEqual([
      "sidecar",
      "other",
    ]);
  });

  test.each([
    "/asset-input",
    "/asset-output",
    "/asset-input/",
    "/asset-output/../asset-output",
    "//asset-input",
  ])(
    "rejects containerPath %s that would shadow a bundler mount",
    (containerPath) => {
      expect(
        () =>
          new DockerBundler({
            image: "alpine",
            command: ["b"],
            volumes: [{ hostPath: "/h", containerPath }],
          }),
      ).toThrow(/reserved for the bundler/);
    },
  );

  test.each(["/asset-output/cache", "/asset-output/a/b/", "/x/../asset-output/y"])(
    "rejects containerPath %s nested under the output, whose writes would bypass the collected output",
    (containerPath) => {
      expect(
        () =>
          new DockerBundler({
            image: "alpine",
            command: ["b"],
            volumes: [{ hostPath: "/h", containerPath }],
          }),
      ).toThrow(/under \/asset-output/);
    },
  );

  test("rejects an empty hostPath", () => {
    expect(
      () =>
        new DockerBundler({
          image: "alpine",
          command: ["b"],
          volumes: [{ hostPath: "", containerPath: "/x" }],
        }),
    ).toThrow(/hostPath/);
  });

  test.each(["", "asset-output", "/asset-output/.."])(
    "rejects containerPath %p that is not a non-empty absolute path",
    (containerPath) => {
      expect(
        () =>
          new DockerBundler({
            image: "alpine",
            command: ["b"],
            volumes: [{ hostPath: "/h", containerPath }],
          }),
      ).toThrow();
    },
  );

  test("allows a path nested under the input mount", () => {
    expect(
      () =>
        new DockerBundler({
          image: "alpine",
          command: ["b"],
          volumes: [
            { hostPath: "/h", containerPath: "/asset-input/node_modules" },
          ],
        }),
    ).not.toThrow();
  });

  test.each(["", "-v"])("rejects volumesFrom entry %p", (entry) => {
    expect(
      () =>
        new DockerBundler({
          image: "alpine",
          command: ["b"],
          volumesFrom: [entry],
        }),
    ).toThrow(/volumesFrom/);
  });

  test("bundlerKey of a bundler without volumes matches the released 0.2.0 key", () => {
    // Pinned from 0.2.0: a change here re-bundles every existing asset.
    expect(new DockerBundler({ image: "alpine", command: ["b"] }).bundlerKey).toBe(
      "docker::a03062779c7511aa",
    );
    expect(
      new DockerBundler({
        image: "alpine",
        command: ["b"],
        bundlingFileAccess: BundlingFileAccess.VOLUME_COPY,
        volumeCopyHelperImage: "busybox",
        environment: { A: "1" },
        user: "1:1",
        workingDirectory: "/w",
        entrypoint: ["sh"],
        network: "host",
        platform: "linux/amd64",
        securityOpt: "no-new-privileges",
        outputFileName: "x.zip",
        volumes: [],
        volumesFrom: [],
      }).bundlerKey,
    ).toBe("docker::b5d2adebcf38d320");
  });

  test("bundlerKey changes with volumes and volumesFrom, and is unchanged when unset", () => {
    const base = { image: "alpine", command: ["b"] };
    const key = (p: object) => new DockerBundler({ ...base, ...p }).bundlerKey;
    const v = (hostPath: string, containerPath = "/c", readOnly?: boolean) => ({
      volumes: [{ hostPath, containerPath, readOnly }],
    });
    const keys = [
      key({}),
      key(v("/a")),
      key(v("/b")),
      key(v("/a", "/d")),
      key(v("/a", "/c", true)),
      key({ volumesFrom: ["x"] }),
      key({ volumesFrom: ["y"] }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(key({ volumes: [], volumesFrom: [] })).toBe(key({}));
    expect(key(v("/a"))).toBe(key(v("/a")));
  });
});
