# @cdktn/bundler-docker

Container-based asset bundler for [CDK Terrain](https://github.com/open-constructs/cdk-terrain).

`DockerBundler` runs a command in a docker container and stages the files the
command writes as a `TerraformAsset`. To build a docker image, use
`@cdktn/provider-docker`. Because the command runs in an image the caller pins, the
artifact is reproducible across machines that share the same image, without
requiring the toolchain on the host. For a build that runs directly on the host
use `@cdktn/bundler-local` instead.

## Usage

```ts
import { TerraformAsset, AssetType } from "cdktn";
import { DockerBundler, BundlingFileAccess } from "@cdktn/bundler-docker";

new TerraformAsset(this, "asset", {
  path: "./src",
  type: AssetType.DIRECTORY,
  bundler: new DockerBundler({
    image: "node:20",
    command: [
      "sh",
      "-c",
      "cp -r /asset-input /tmp/src && cd /tmp/src && npm ci && npm run build -- --out /asset-output",
    ],
    environment: { HOME: "/tmp" },
    bundlingFileAccess: BundlingFileAccess.BIND_MOUNT,
  }),
});
```

The container mounts the source directory read-only at `/asset-input` in both
file access modes. The build writes its output to `/asset-output`. A build step
that writes to `/asset-input` fails. Copy the source to a writable path inside
the container first.

`DockerBundler` accepts only directory sources. A file source throws before the
container starts.

### Output type

`outputType` declares the shape of the artifact. The default,
`BundleOutputType.DIRECTORY`, stages `/asset-output` as a directory. Set
`BundleOutputType.FILE` when the command writes exactly one file, for example
an archive. Use `FILE` with `AssetType.FILE`.

`outputFileName` names the staged file. When you set `outputFileName` and omit
`outputType`, the output type is `FILE`.

### Entrypoint

The `entrypoint` option sets `--entrypoint` to the first array element. The
remaining elements go before `command` in the container arguments.

### Bundler key

The bundler key covers the image, command, file access mode, environment,
entrypoint, working directory, platform, network, security option, user, output
type, helper image, `volumes` and `volumesFrom`.

### Extra volumes

`volumes` (`DockerVolume[]`: `hostPath`, `containerPath`, optional `readOnly`)
adds bind mounts to the build container, and `volumesFrom` (`string[]`) adds
`--volumes-from <container>` flags. Both work under `BIND_MOUNT` and
`VOLUME_COPY` and apply to the build container only, not to the `VOLUME_COPY`
helper containers. Under `VOLUME_COPY` the host paths must still be shareable
with the docker daemon, and the `volumesFrom` containers must already exist.

Each volume is passed as `--mount type=bind`, not the `-v` aws-cdk uses, so
the host path must already exist (docker does not create it), a relative
`hostPath` is resolved against the current directory rather than taken as a
named volume, and no SELinux relabelling (`:z`) is applied. A volume that a
`volumesFrom` container holds at `/asset-input` or `/asset-output` is
silently overridden by the bundler's own mount. A volume it holds under
`/asset-output` is not checked or overridden: files the build writes there
do not reach the bundled output.

```ts
new DockerBundler({
  image: "node:22",
  command: ["sh", "-c", "npm ci && npm run build && cp -r dist/. /asset-output"],
  volumes: [{ hostPath: "/var/cache/npm", containerPath: "/root/.npm" }],
  volumesFrom: ["build-tools"],
});
```

`hostPath` must be non-empty, and `containerPath` must be a non-empty
absolute path. A `containerPath` of `/asset-input` or `/asset-output`, or one
under `/asset-output`, throws at construction time, so an extra volume cannot
shadow the source or hide files from the output. A `containerPath` under
`/asset-input` must already exist as a directory in the source, because the
input is mounted read-only. Both options
are part of the bundler key. A `hostPath` enters the key exactly as given,
like `environment` values, so use stable paths if the key must match across
machines. The contents behind a host path are not hashed.

### Host paths

Bind mounts use `--mount type=bind`. Host paths that contain `:` (for example
`C:\work`) or `,` work. The bundler resolves relative host paths to absolute
paths.

### Images

`DockerBundler` accepts only a registry reference in `image`. Build and push a
custom image before you use it.

### File access modes

- `BIND_MOUNT` (default) — bind-mounts the host source and output directories
  into the container. Fastest, but requires the host paths to be shareable with
  the docker daemon.
- `VOLUME_COPY` — copies the source into a named volume, runs the build, and
  copies the output back out. Works with a remote docker daemon where bind
  mounts are unavailable. Helper containers and volumes are cleaned up even when
  the build fails.

`VOLUME_COPY` uses a short-lived helper container to seed the input volume and
set the ownership of the output volume. The build container mounts the input
volume read-only and the output volume read-write. The helper runs as root (`-u 0`) with `--entrypoint sh`. It uses the same
`platform`, `network`, and `securityOpt` as the build container. It reuses the build image for this by default, so the
bundler never pulls an image the caller did not specify. If the build image has
no POSIX shell or `chown` (e.g. a `scratch`- or distroless-based image), set
`volumeCopyHelperImage` to any small image that does.

`VOLUME_COPY` accepts only `user` values that match `/^\w[\w.:-]*$/`.

The docker binary can be overridden with the `CDK_DOCKER` environment variable.
If the docker binary is missing or not executable, `bundle` declines, so a
`ChainBundler` continues with the next bundler. The bundler spawns the binary
without a shell, so `CDK_DOCKER` must name an
executable, not a `.cmd` or `.bat` wrapper.

## License

Mozilla Public License 2.0
