# Scheduled collector releases

The launcher pins the Ed25519 public key in `packages/cli/runner/release.pub`. Keep the matching signing key in the signing account's private home directory at `~/.config/quotanerf-release/signing.pem`. Keep a secure backup apart from the build environment. Losing this key requires a manual launcher upgrade. Never send the private key to the build host or CI, or include it in a package.

GitHub Actions builds and publishes each version from a tag. The [release workflow](../.github/workflows/release.yml) builds the six collectors with the Go toolchain pinned by the `toolchain` line in `packages/cli/runner/go.mod`, publishes the npm package with provenance, attests the collectors and the package tarball, and attaches them with `SHA256SUMS` to a GitHub release. The signing key stays offline and signs the collectors that CI built.

1. Choose a higher stable CLI version and set it in `packages/cli/package.json`. Run the CLI tests, Go tests and `pnpm --filter quotanerf test:tear` (needs Bun). In `packages/cli`, run `pnpm pack`, extract the archive and test the packaged commands. Collector builds are reproducible, so these collectors match the ones CI builds from the same commit. Merge the version change to `main`.
2. Tag that commit on `main` and push the tag:

   ```sh
   VERSION=0.1.24
   git tag "v$VERSION" <commit>
   git push origin "v$VERSION"
   ```

   The workflow checks the tag against the package version and `main`, runs the checks, packs the CLI, rebuilds the collectors from a clean source tree to confirm the checksums, then waits for approval of the `release` environment. You can test the exact archive before approving: `gh run download <run-id> --repo Microck/quotanerf --name release`. After approval it attests the files, creates the GitHub release and publishes to npm. If the publish job fails, use "Re-run failed jobs" so it reuses the same build. It updates the existing release and skips npm if that exact archive is already published.
3. On the signing machine, download the published package and check it against the attestations and checksums:

   ```sh
   VERSION=0.1.24
   mkdir -p "$HOME/quotanerf-release/$VERSION" && cd "$HOME/quotanerf-release/$VERSION"
   npm pack "quotanerf@$VERSION"
   gh attestation verify "quotanerf-$VERSION.tgz" --repo Microck/quotanerf \
     --signer-workflow Microck/quotanerf/.github/workflows/release.yml --source-ref "refs/tags/v$VERSION"
   gh release download "v$VERSION" --repo Microck/quotanerf --pattern SHA256SUMS
   tar -xzf "quotanerf-$VERSION.tgz"
   (cd package/dist && sha256sum -c ../../SHA256SUMS)
   ```

   On macOS use `shasum -a 256 -c` instead of `sha256sum -c`. Stop if any check fails.
4. From the repository root, check out the tag and sign that package: `node packages/cli/sign-release.mjs "$HOME/quotanerf-release/$VERSION/package"`. The script writes signed manifests and content-addressed binaries under `apps/web/public/updates`. These generated files stay out of version control.
5. Build the dashboard with the signed files present. For a separate build host, copy the signed updates directory to `apps/web/dist/updates` after the build. Include this directory on every site deployment. A fresh checkout needs the signed files from the last release even if the CLI has not changed. Deploy the dashboard through Alchemy.
6. Check that the update channel serves the attested collectors. From `$HOME/quotanerf-release/$VERSION`:

   ```sh
   while read -r hash file; do
     target=$(echo "$file" | sed -e 's/^sync-//' -e 's/\.exe$//' -e 's/^win32/windows/' -e 's/x64$/amd64/')
     if curl -fsS "https://quotanerf.micr.dev/updates/$target.json" | grep -q "\"sha256\":\"$hash\"" &&
        curl -fsS "https://quotanerf.micr.dev/updates/$hash.bin" | sha256sum | grep -q "^$hash "; then
       echo "$target OK"
     else
       echo "$target MISMATCH"
     fi
   done < SHA256SUMS
   ```

   The manifest names follow Go conventions, `<os>-<arch>.json`.

Keep the launcher's `--collect` invocation, exit code 3 for delivery failures, and persisted state readable by the previous collector. Test the rollback path before releasing. If a release fails in the field, publish a corrected higher version. Clients reject replays of a previously tried release. The original executable still handles startup, release verification and the Antigravity status hook. Changes to those require a new launcher installation.

## Rebuilding a release

Anyone can rebuild the collectors of a tagged release and compare them with the published checksums. You need Node 22 or newer, Go 1.22 or newer and the GitHub CLI. The build script makes Go download the pinned toolchain if yours differs, and ignores local Go settings that change the output.

```sh
VERSION=0.1.24
git clone --branch "v$VERSION" https://github.com/Microck/quotanerf.git
cd quotanerf
node packages/cli/build-runner.mjs --all
gh release download "v$VERSION" --repo Microck/quotanerf --pattern SHA256SUMS
(cd packages/cli/dist && sha256sum -c ../../../SHA256SUMS)
```

The script needs no `pnpm install`. Releases before the release workflow were built on the maintainer's machine and won't match.
