# Releasing Canvas (npm and EmDash Registry)

Canvas publishes independently from other DinkusKit repositories—no synchronized multi-repo launch is required. A single hardened workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) builds and verifies both artifacts once, then publishes them independently via OpenID Connect (OIDC) with zero static npm or AT Protocol credentials stored in GitHub:

- **npm package:** `@dinkuskit/canvas` (trusted merchant host library, editor, optional board modules)
- **EmDash Registry plugin:** `dinkus-canvas` (sandboxed EmDash 1.8.0 plugin from [`plugin/`](../plugin), publisher `did:plc:ekk4pjmkh3k3ql2kfoex3qt4`)

## Release triggers

| Trigger | Condition | npm (`@dinkuskit/canvas`) | EmDash Registry (`dinkus-canvas`) |
| --- | --- | --- | --- |
| Push tag `vX.Y.Z` | Stable canonical SemVer; `package.json` and `plugin/package.json` both equal `X.Y.Z` | Publishes verified tarball via OIDC (`--tag latest`, or monotonic maintenance/archive tag if a higher version already leads `latest`) | Attests and publishes verified `dinkus-canvas` bundle via OIDC + Sigstore build provenance, then verifies the published PDS record, blob, and identity |
| Push tag `vX.Y.Z-beta.N` | Beta canonical SemVer; `package.json` and `plugin/package.json` both equal `X.Y.Z-beta.N` | Publishes verified tarball via OIDC (`--tag beta`, or monotonic archive tag) | Builds and validates the plugin archive, but **skips** publishing a prerelease to the stable `dinkus-canvas` Registry listing |
| `workflow_dispatch` (`action=dry-run`) | Any branch or tag ref | Runs all tests, models, packs tarball, and runs isolated consumer smoke test; **does not publish** | Builds and validates the actual `dinkus-canvas` archive (identity, capabilities, files, 120 KiB soft headroom, upstream hard limits); **does not publish** |
| `workflow_dispatch` (`action=retry-publish`) | Must target an existing `v*.*.*` tag ref | Safely skips if the exact immutable tarball (matching SHA-512 SRI, `gitHead`, and attestation) is already published; otherwise publishes | Safely skips upload on `vX.Y.Z` if the PDS record already exists with matching provenance, verified GitHub attestation, and byte-identical inner files; otherwise publishes |

`pull_request`, `pull_request_target`, untrusted forks, non-public repositories, mismatched tag commits, non-canonical SemVer, and misaligned root/plugin versions fail closed before any OIDC publish job can run.

## Build-once verification and size budgets

The `pack` job runs with `contents: read` only. It executes root tests, TLA+ models, plugin tests, packs `@dinkuskit/canvas` once, smoke-tests it in an isolated consumer directory, and runs [`plugin/scripts/bundle-and-verify.mjs`](../plugin/scripts/bundle-and-verify.mjs) to produce and validate the exact `dinkus-canvas` `.tar.gz` archive uploaded to the publish job:

- **Identity:** `slug` / `manifest.id` is `dinkus-canvas`, `publisher` is `did:plc:ekk4pjmkh3k3ql2kfoex3qt4`, `repo` is `https://github.com/dinkuskit/canvas`, and `manifest.version` matches the target version.
- **Trust contract:** `capabilities` is strictly `["admin.editor-draft:read", "admin.editor-draft:patch"]`, `allowedHosts` is `[]`, `declaredAccess` is limited to `admin.editorDraftRead` and `admin.editorDraftPatch`, all routes have `public: false` with explicit permissions, and the `canvas` editor panel targets `pages` (`title`, `layout`).
- **Archive safety and limits:**
  - Allowed files only (`manifest.json`, `backend.js`, optional `admin.js`); no symlinks, path traversal, or colliding paths.
  - Canvas soft headroom budget: **120 KiB (122,880 B)** per file (enforced fail-closed).
  - Upstream EmDash Registry hard limits: **128 KiB (131,072 B)** per file, **256 KiB (262,144 B)** aggregate file contents, **384 KiB (393,216 B)** compressed gzip size, **20** files max, **32** tar entries max.

## Pre-release version alignment

Before creating a release tag `vX.Y.Z` (or `vX.Y.Z-beta.N`):

1. Align the version in both root `package.json` (`package-lock.json`) and `plugin/package.json` (`plugin/package-lock.json`) to `X.Y.Z` in the release commit.
2. Run local checks (root tests, TLA+ models, plugin tests, `actionlint`, and `node plugin/scripts/bundle-and-verify.mjs --plugin-dir plugin --expected-version X.Y.Z`).
3. After approval, push the tag `vX.Y.Z` on the verified commit.

## One-time publisher prerequisites

Neither npm nor the EmDash Registry requires any static secret in GitHub Actions. Complete these one-time publisher steps before the first live `vX.Y.Z` tag release:

### 1. npm OIDC Trusted Publishing (`@dinkuskit/canvas`)

1. Ensure `@dinkuskit/canvas` exists on npmjs.com (already bootstrapped if prior releases exist).
2. In npm package settings for `@dinkuskit/canvas`, configure **Trusted Publisher** for GitHub Actions:
   - Repository: `dinkuskit/canvas`
   - Workflow filename: `release.yml`
   - Environment: *(none)*
3. Require 2FA and disallow static publish tokens.

### 2. EmDash Registry publisher setup (`dinkus-canvas`)

Run from a local checkout with the publisher Atmosphere account (`did:plc:ekk4pjmkh3k3ql2kfoex3qt4`) using the pinned CLI in `plugin/`:

1. **Authenticate locally:**
   ```sh
   (cd plugin && npx emdash-plugin login <publisher-handle-or-did>)
   ```
2. **Create the signed package profile** (`com.emdashcms.experimental.package.profile` for `dinkus-canvas`) binding it to this repository with required provenance:
   ```sh
   (cd plugin && npx emdash-plugin profile setup \
     --repository https://github.com/dinkuskit/canvas \
     --provenance required \
     --confirmation escalation-only)
   ```
   Without this profile, the delegated release service fails closed before upload with `PACKAGE_PROFILE_REQUIRED`.
3. **Authorize the delegated release service** (browser OAuth handoff limited to creating release records and uploading blobs; cannot alter profiles):
   ```sh
   (cd plugin && npx emdash-plugin release delegate --service-url https://releases.emdashcms.com)
   ```
   Optionally enroll a passkey for release approval:
   ```sh
   (cd plugin && npx emdash-plugin release enrol --service-url https://releases.emdashcms.com)
   ```
4. **First live tag run approval:** On the first live `vX.Y.Z` run, `publish-registry` waits (`wait-for-approval: "true"`, up to 30 minutes) and prints a repository workflow connection link (and first-release approval link if required) in the GitHub Actions job summary. Verify the repository (`dinkuskit/canvas`), workflow (`.github/workflows/release.yml`), and tag scope, then approve. Subsequent tags reuse the approved connection scope unless plugin permissions escalate.

## Retry after partial success

Because `publish` (npm) and `publish-registry` (EmDash Registry) run as independent jobs after `pack`, one target can succeed while the other fails (for example, due to an approval timeout, transient registry outage, or missing one-time setup).

To recover safely:

1. Resolve the cause of the failed target (for example, finish one-time profile setup or approve the release intent).
2. Trigger **Release** manually via `workflow_dispatch` on the **exact same `vX.Y.Z` tag ref** with `action=retry-publish`.
3. Each job probes its target fail-closed:
   - **npm:** If `@dinkuskit/canvas@X.Y.Z` is already present with matching SHA-512 SRI, matching `gitHead`, and a recorded attestation, `publish` skips cleanly. Any integrity, commit, or attestation conflict fails closed.
   - **EmDash Registry:** If `at://did:plc:ekk4pjmkh3k3ql2kfoex3qt4/com.emdashcms.experimental.package.release/dinkus-canvas:X.Y.Z` already exists on the publisher PDS, `publish-registry` skips upload, downloads the published blob, verifies its multihash checksum, validates the archive contract, verifies byte-for-byte equivalence of every inner file (`backend.js`, `manifest.json`) against the locally built bundle, verifies `sourceRepository` and `builderId`, and runs `gh attestation verify` against `dinkuskit/canvas/.github/workflows/release.yml` and the tag ref. Any conflicting immutable artifact, identity mismatch, or failed attestation fails closed.

## Local verification vs. live publication

Automated CI ([`.github/workflows/registry-release-check.yml`](../.github/workflows/registry-release-check.yml)) and local tests verify:

- Fail-closed gate behavior, archive validation (120 KiB soft headroom and upstream hard limits), and mock partial-success / duplicate / conflicting-artifact / auth / transport failure handling (`node --test plugin/test/release/registry-release.test.js`).
- Real built plugin execution on a disposable clean EmDash 1.8.0 site with no other DinkusKit plugins and no external app, including restart persistence, stale rejection, human review before draft apply, EmDash publish, permission denial and recovery, and removal preserving pages (`node --test plugin/test/release/standalone-plugin.test.js`).

Local checks and offline mocks do **not** exercise live GitHub OIDC token minting, live `releases.emdashcms.com` approval flows, live ATProto PDS writes, or installing `dinkus-canvas` from the public EmDash Registry aggregator. Those happen only on a human-approved live `vX.Y.Z` tag release after the one-time publisher prerequisites above are complete.
