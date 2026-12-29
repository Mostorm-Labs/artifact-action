# Local artifact actions

Self-hosted Linux runners with a common **trusted POSIX filesystem**. Files are copied directly, without a GitHub Artifact upload, package install, or network service. These files do not appear in GitHub's Artifacts tab or REST API. Requires a runner supporting JavaScript actions with Node 24.

## Setup and trust boundary

Provision `/var/lib/mostorm/artifacts` outside the checkout and runner temp directory. Use a dedicated runner account and a private directory (0700). Jobs need the same filesystem and UID; matching runner labels alone do not ensure this. `storage-root` overrides the absolute path on both actions. Directories must not use symlinks.

**Only use for nonsensitive files between trusted jobs.** Repository IDs are namespaces, not ACLs. Processes sharing a UID can read or change the store, including during a transfer. Never treat a digest from the store as proof of origin. Pass the producer's digest via job outputs. Do not share this account with untrusted PR jobs or rely on it for signing. Keep secrets and private keys out of input directories.

Enable private action sharing for authorized consumers in Settings → Actions → General → Access. Replace `FULL_COMMIT_SHA` with the reviewed commit and `local-store-01` with a label tied to the storage host. Build the site before uploading.

```yaml
jobs:
  build:
    runs-on: [self-hosted, linux, local-store-01]
    outputs:
      digest: ${{ steps.store.outputs.artifact-digest }}
    steps:
      # Checkout and build steps go here.
      - id: store
        uses: Mostorm-Labs/artifact-action/upload@FULL_COMMIT_SHA
        with:
          name: pages
          path: apps/web/dist
          retention-days: 7
  deploy:
    needs: build
    runs-on: [self-hosted, linux, local-store-01]
    steps:
      - uses: Mostorm-Labs/artifact-action/download@FULL_COMMIT_SHA
        with:
          name: pages
          path: ${{ runner.temp }}/pages-${{ github.run_id }}-${{ github.run_attempt }}
          expected-digest: ${{ needs.build.outputs.digest }}
```

## Contract

- `upload` accepts one directory (contents copied) or one file (basename preserved). No globs, symlinks, devices or empty directories. Dotfiles are excluded unless `include-hidden-files: true`. `if-no-files-found` accepts `error` (default), `warn`, `ignore`. Keep 1–90 days, default 7. No compression. Files restore as 0600 or 0700 depending on the executable bit.
- Storage: `<root>/<repository-id>/<run-id>/<attempt>/<name>/{files/,metadata.json}`. A temporary directory is renamed after successful copy. Existing artifacts are not overwritten. Names must match `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`.
- `download` requires a **new** output directory. Defaults to the latest attempt containing that name, up to the current attempt; set `run-attempt` to pin. Expired or corrupt artifacts fail closed. Set `run-id` for a different run in the same repository; `expected-digest` is mandatory then. No cross-repository lookup.
- Both actions output `artifact-id`, `artifact-size` (bytes), `artifact-path`, `run-attempt`, `artifact-digest` (SHA-256 of a sorted tree inventory including relative paths, sizes, normalized modes and SHA-256 file digests, not the raw ZIP checksum).

## Operations

Use Node 24. Run `npm test` with no installation. Schedule cleanup separately under the storage owner, not root. First inspect `node src/cleanup.mjs /var/lib/mostorm/artifacts`, then add `--apply` to remove expired artifacts. Retention rejects expired reads even when cleanup is not scheduled. Cleanup skips symlinks and interrupted staging directories; check disk space and inspect orphan `.staging-*` directories manually when idle. No quota management, HTTP download endpoint or S3 backend is included.
