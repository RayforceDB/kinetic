# Standalone Kinetic CLI packaging

Run `./packaging/build.sh` after adding the repository-root `kinetic.ts` entry.
The build requires Bun and either `sha256sum` or `shasum`. Bun may download
target runtimes for cross-compilation.

The script writes five release files to `packaging/dist/`. The Linux x64 build
uses Bun's baseline target.

- `kinetic-linux-x64`
- `kinetic-linux-arm64`
- `kinetic-darwin-x64`
- `kinetic-darwin-arm64`
- `SHA256SUMS`

The installer expects those exact asset names on the latest GitHub release of
`RayforceDB/kinetic`. Keep the manifest and binaries together from the same
build.

## Install

With a copy of `install.sh`, run `sh install.sh`. The installer uses `curl`
and either `sha256sum` or `shasum` to download and verify the binary for the
current platform. It installs to `$HOME/.local/bin/kinetic` as the current
user. Git, Bun, and sudo are unnecessary on the install machine.

Run `"$HOME/.local/bin/kinetic"` directly, or add its directory to `PATH`
for the current shell:

```sh
export PATH="$HOME/.local/bin:$PATH"
kinetic
```

For future shells, add the export to your shell's startup file yourself if
needed. The installer leaves shell profiles untouched.

## Offline fixtures

Run `./packaging/test.sh` to check the build commands and installer against
local fixtures.
