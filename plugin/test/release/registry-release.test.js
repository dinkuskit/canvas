import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

const execFileAsync = promisify(execFile);
import {
  BUNDLE_LIMITS,
  EXPECTED_GITHUB_REPO,
  EXPECTED_NPM_PACKAGE,
  EXPECTED_PLUGIN_SLUG,
  EXPECTED_PUBLISHER_DID,
  EXPECTED_REPO_URL,
  RELEASE_COLLECTION,
  RELEASE_EXTENSION_NSID,
  SLSA_PREDICATE_TYPE,
  computeSha256Hex,
  computeSha256Multihash,
  computeSha512Sri,
  evaluatePublishActionOutcome,
  evaluateReleaseGate,
  parsePluginManifestJsonc,
  probeAndPlanNpmPublish,
  probePdsRelease,
  resolvePdsEndpoint,
  validatePluginBundleBytes,
  verifyPublishedPdsRelease,
} from "../../scripts/registry-release-lib.mjs";

const pluginDir = fileURLToPath(new URL("../..", import.meta.url));
const repoDir = path.resolve(pluginDir, "..");
const scriptsDir = path.join(pluginDir, "scripts");

const BASE_ROOT_PKG = { name: EXPECTED_NPM_PACKAGE, version: "0.2.0" };
const BASE_PLUGIN_PKG = { name: "@dinkuskit/canvas-plugin", version: "0.2.0", private: true };
const BASE_PLUGIN_MANIFEST = {
  slug: EXPECTED_PLUGIN_SLUG,
  publisher: EXPECTED_PUBLISHER_DID,
  repo: EXPECTED_REPO_URL,
};

/** Builds a valid USTAR tar.gz archive in memory for negative/positive archive tests. */
function makeTarGz(entries, { trailingGarbage = false, truncateEnd = false } = {}) {
  const blocks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const name = entry.rawName ?? entry.name;
    header.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    const content = entry.content ? Buffer.from(entry.content) : Buffer.alloc(0);
    const sizeOctal = `${content.byteLength.toString(8).padStart(11, "0")}\0`;
    header.write(sizeOctal, 124, 12, "ascii");
    const mtime = entry.mtime ?? 1700000000;
    header.write(`${mtime.toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    const typeFlag = entry.typeFlag ?? "0";
    header[156] = typeFlag.charCodeAt(0);
    if (entry.linkName) {
      header.write(entry.linkName, 157, Math.min(Buffer.byteLength(entry.linkName), 100), "utf8");
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);

    if (content.byteLength > 0) {
      blocks.push(content);
      const rem = content.byteLength % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  if (!truncateEnd) {
    blocks.push(Buffer.alloc(1024, 0));
  }
  if (trailingGarbage) {
    const junk = Buffer.alloc(512, 0);
    junk[0] = 0x42;
    blocks.push(junk);
  }
  return gzipSync(Buffer.concat(blocks));
}

function validManifestObj(overrides = {}) {
  return {
    id: EXPECTED_PLUGIN_SLUG,
    version: "0.2.0",
    declaredAccess: {
      admin: {
        editorDraftRead: {},
        editorDraftPatch: {},
      },
    },
    capabilities: ["admin.editor-draft:read", "admin.editor-draft:patch"],
    allowedHosts: [],
    storage: { proposals: { indexes: ["entryId"] } },
    hooks: [],
    routes: [
      { name: "admin", methods: ["POST"], public: false, permission: "content:edit_any" },
      { name: "editor/panel", methods: ["POST"], public: false, permission: "content:edit_any" },
    ],
    admin: {
      pages: [{ path: "/overview", label: "Canvas", icon: "layout" }],
      editorPanels: [
        {
          id: "canvas",
          title: "Canvas",
          route: "editor/panel",
          collections: ["pages"],
          draft: {
            read: { fields: ["title", "layout"] },
            patch: { fields: ["title", "layout"] },
          },
        },
      ],
    },
    ...overrides,
  };
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makePdsReleaseRecord({
  did = EXPECTED_PUBLISHER_DID,
  slug = EXPECTED_PLUGIN_SLUG,
  version = "0.2.0",
  blobCid = "bafkreitestblobcid000000000000000000000000000000000000000000",
  blobBytes,
  checksum = computeSha256Multihash(blobBytes),
  sourceRepository = EXPECTED_REPO_URL,
  builderId = `https://github.com/${EXPECTED_GITHUB_REPO}/.github/workflows/release.yml@refs/tags/v${version}`,
  predicateType = SLSA_PREDICATE_TYPE,
  overrides = {},
}) {
  const rkey = `${slug}:${version}`;
  return {
    uri: `at://${did}/${RELEASE_COLLECTION}/${rkey}`,
    cid: "bafyreitestrecordcid0000000000000000000000000000000000000000",
    value: {
      $type: RELEASE_COLLECTION,
      package: slug,
      version,
      artifacts: {
        package: {
          blob: {
            $type: "blob",
            ref: { $link: blobCid },
            mimeType: "application/gzip",
            size: blobBytes.byteLength,
          },
          checksum,
          contentType: "application/gzip",
        },
      },
      extensions: {
        [RELEASE_EXTENSION_NSID]: {
          $type: RELEASE_EXTENSION_NSID,
          declaredAccess: { admin: { editorDraftRead: {}, editorDraftPatch: {} } },
          provenance: {
            url: `https://releases.emdashcms.com/v1/provenance/${checksum}`,
            checksum,
            builderId,
            predicateType,
            sourceRepository,
          },
        },
      },
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Fail-closed release gate tests
// ---------------------------------------------------------------------------
test("release gate enforces fail-closed event, visibility, repo, tag, SemVer, and alignment rules", () => {
  const sha = "a".repeat(40);
  const stableTagInput = {
    eventName: "push",
    dispatchAction: "",
    repository: EXPECTED_GITHUB_REPO,
    repositoryVisibility: "public",
    ref: "refs/tags/v0.2.0",
    githubSha: sha,
    tagCommit: sha,
    headCommit: sha,
    rootPkg: BASE_ROOT_PKG,
    pluginPkg: BASE_PLUGIN_PKG,
    pluginManifest: BASE_PLUGIN_MANIFEST,
  };

  const stable = evaluateReleaseGate(stableTagInput);
  assert.equal(stable.isDryRun, false);
  assert.equal(stable.releaseMode, "stable");
  assert.equal(stable.plannedDistTag, "latest");
  assert.equal(stable.publishNpm, true);
  assert.equal(stable.publishRegistry, true);
  assert.equal(stable.versionAligned, true);

  // Beta tag preserves npm --tag beta and skips stable dinkus-canvas Registry listing.
  const beta = evaluateReleaseGate({
    ...stableTagInput,
    ref: "refs/tags/v0.2.0-beta.1",
    rootPkg: { ...BASE_ROOT_PKG, version: "0.2.0-beta.1" },
    pluginPkg: { ...BASE_PLUGIN_PKG, version: "0.2.0-beta.1" },
  });
  assert.equal(beta.releaseMode, "beta");
  assert.equal(beta.plannedDistTag, "beta");
  assert.equal(beta.publishNpm, true);
  assert.equal(beta.publishRegistry, false);

  // Dry-run on main branch never publishes npm or Registry, even when root/plugin versions differ.
  const dryRun = evaluateReleaseGate({
    eventName: "workflow_dispatch",
    dispatchAction: "dry-run",
    repository: EXPECTED_GITHUB_REPO,
    repositoryVisibility: "public",
    ref: "refs/heads/main",
    githubSha: sha,
    rootPkg: { ...BASE_ROOT_PKG, version: "0.1.1" },
    pluginPkg: { ...BASE_PLUGIN_PKG, version: "0.1.0" },
    pluginManifest: BASE_PLUGIN_MANIFEST,
  });
  assert.equal(dryRun.isDryRun, true);
  assert.equal(dryRun.publishNpm, false);
  assert.equal(dryRun.publishRegistry, false);
  assert.equal(dryRun.targetVersion, "0.1.1");
  assert.equal(dryRun.pluginTargetVersion, "0.1.0");
  assert.equal(dryRun.versionAligned, false);
  assert.equal(dryRun.warnings.length, 1);

  // Reject pull_request / pull_request_target / schedule.
  for (const eventName of ["pull_request", "pull_request_target", "schedule", "issue_comment"]) {
    assert.throws(
      () => evaluateReleaseGate({ ...stableTagInput, eventName }),
      { code: "UNSUPPORTED_EVENT" },
      eventName,
    );
  }

  // Reject invalid dispatch action.
  assert.throws(
    () => evaluateReleaseGate({ ...stableTagInput, eventName: "workflow_dispatch", dispatchAction: "publish" }),
    { code: "INVALID_DISPATCH_ACTION" },
  );

  // Reject private/internal repo on publish.
  assert.throws(
    () => evaluateReleaseGate({ ...stableTagInput, repositoryVisibility: "private" }),
    { code: "NON_PUBLIC_REPOSITORY" },
  );

  // Reject fork / untrusted repository on publish.
  assert.throws(
    () => evaluateReleaseGate({ ...stableTagInput, repository: "attacker/canvas" }),
    { code: "UNTRUSTED_REPOSITORY" },
  );

  // Reject non-tag ref on retry-publish.
  assert.throws(
    () =>
      evaluateReleaseGate({
        ...stableTagInput,
        eventName: "workflow_dispatch",
        dispatchAction: "retry-publish",
        ref: "refs/heads/main",
      }),
    { code: "TAG_REQUIRED" },
  );

  // Reject tag commit SHA mismatch.
  assert.throws(
    () => evaluateReleaseGate({ ...stableTagInput, tagCommit: "b".repeat(40) }),
    { code: "TAG_COMMIT_MISMATCH" },
  );

  // Reject non-canonical SemVer.
  for (const badTag of ["refs/tags/v0.2", "refs/tags/v0.2.0-rc.1", "refs/tags/v0.2.0+meta"]) {
    assert.throws(
      () => evaluateReleaseGate({ ...stableTagInput, ref: badTag }),
      { code: "INVALID_SEMVER" },
      badTag,
    );
  }

  // Reject root package.json version mismatch.
  assert.throws(
    () => evaluateReleaseGate({ ...stableTagInput, rootPkg: { ...BASE_ROOT_PKG, version: "0.1.9" } }),
    { code: "VERSION_MISMATCH" },
  );

  // Reject plugin/package.json version mismatch on tag (fail-closed!).
  assert.throws(
    () => evaluateReleaseGate({ ...stableTagInput, pluginPkg: { ...BASE_PLUGIN_PKG, version: "0.1.0" } }),
    { code: "PLUGIN_VERSION_MISMATCH" },
  );

  // Reject manifest identity mismatches (slug, publisher DID, repo URL).
  assert.throws(
    () => evaluateReleaseGate({ ...stableTagInput, pluginManifest: { ...BASE_PLUGIN_MANIFEST, slug: "other" } }),
    { code: "PLUGIN_IDENTITY_MISMATCH" },
  );
  assert.throws(
    () =>
      evaluateReleaseGate({
        ...stableTagInput,
        pluginManifest: { ...BASE_PLUGIN_MANIFEST, publisher: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" },
      }),
    { code: "PLUGIN_IDENTITY_MISMATCH" },
  );
  assert.throws(
    () =>
      evaluateReleaseGate({
        ...stableTagInput,
        pluginManifest: { ...BASE_PLUGIN_MANIFEST, repo: "https://github.com/other/canvas" },
      }),
    { code: "PLUGIN_IDENTITY_MISMATCH" },
  );
});

// ---------------------------------------------------------------------------
// 2. Real plugin bundle build-once + archive validator + negative tests
// ---------------------------------------------------------------------------
test("bundle-and-verify builds real dinkus-canvas archive once and enforces soft/hard limits and identity", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-bundle-test-"));
  try {
    const outDir = path.join(tempDir, "out");
    const metaPath = path.join(tempDir, "bundle-meta.json");
    const pluginPkg = JSON.parse(fs.readFileSync(path.join(pluginDir, "package.json"), "utf8"));

    // Build once via CLI script.
    const buildOut = execFileSync(
      process.execPath,
      [
        path.join(scriptsDir, "bundle-and-verify.mjs"),
        "--plugin-dir",
        pluginDir,
        "--out-dir",
        outDir,
        "--meta-path",
        metaPath,
        "--expected-version",
        pluginPkg.version,
      ],
      { encoding: "utf8" },
    );
    assert.match(buildOut, /Verified EmDash plugin bundle/);
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.equal(meta.slug, EXPECTED_PLUGIN_SLUG);
    assert.equal(meta.version, pluginPkg.version);
    assert.equal(meta.publisherDid, EXPECTED_PUBLISHER_DID);
    assert.equal(meta.repoUrl, EXPECTED_REPO_URL);
    assert.deepEqual(Object.keys(meta.files).sort(), ["backend.js", "manifest.json"]);
    assert.ok(meta.compressedBytes < BUNDLE_LIMITS.compressedBytes);
    assert.ok(meta.headroom.largestFileBytes <= BUNDLE_LIMITS.softFileBytes);
    assert.ok(meta.headroom.softHeadroomBytes >= 0);
    assert.ok(meta.headroom.hardHeadroomBytes > 8 * 1024);

    // Re-verify existing artifact without rebuilding (matches publish-registry job).
    const tarballPath = path.join(outDir, meta.bundleName);
    const verifyOut = execFileSync(
      process.execPath,
      [
        path.join(scriptsDir, "bundle-and-verify.mjs"),
        "--plugin-dir",
        pluginDir,
        "--verify-existing",
        tarballPath,
        "--expected-version",
        meta.version,
        "--expected-sha256",
        meta.sha256,
        "--expected-multihash",
        meta.multihash,
        "--expected-size",
        String(meta.compressedBytes),
      ],
      { encoding: "utf8" },
    );
    assert.match(verifyOut, /Verified EmDash plugin bundle/);

    // Verify real plugin/emdash-plugin.jsonc parses cleanly with JSONC comments.
    const manifestJsonc = parsePluginManifestJsonc(
      fs.readFileSync(path.join(pluginDir, "emdash-plugin.jsonc"), "utf8"),
    );
    assert.equal(manifestJsonc.slug, EXPECTED_PLUGIN_SLUG);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("validatePluginBundleBytes rejects soft/hard limit breaches, unsafe archives, and contract drift", async () => {
  const validManifest = JSON.stringify(validManifestObj());
  const validBackend = "export default {};\n";

  // Baseline valid archive passes.
  const good = makeTarGz([
    { name: "manifest.json", content: validManifest },
    { name: "backend.js", content: validBackend },
  ]);
  const res = await validatePluginBundleBytes(good, { expectedVersion: "0.2.0" });
  assert.equal(res.slug, EXPECTED_PLUGIN_SLUG);
  assert.equal(res.version, "0.2.0");

  // 120 KiB soft headroom exceeded (121 KiB <= 128 KiB hard limit, > 120 KiB soft limit).
  const overSoft = makeTarGz([
    { name: "manifest.json", content: validManifest },
    { name: "backend.js", content: Buffer.alloc(121 * 1024, 0x61) },
  ]);
  await assert.rejects(
    () => validatePluginBundleBytes(overSoft, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_SOFT_HEADROOM_EXCEEDED" },
  );

  // 128 KiB upstream hard per-file limit exceeded (129 KiB).
  const overHard = makeTarGz([
    { name: "manifest.json", content: validManifest },
    { name: "backend.js", content: Buffer.alloc(129 * 1024, 0x61) },
  ]);
  await assert.rejects(
    () => validatePluginBundleBytes(overHard, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_FILE_SIZE_EXCEEDED" },
  );

  // 256 KiB aggregate limit exceeded (three 100 KiB files -> 300 KiB > 256 KiB).
  const overAgg = makeTarGz([
    { name: "manifest.json", content: validManifest },
    { name: "backend.js", content: Buffer.alloc(100 * 1024, 0x61) },
    { name: "admin.js", content: Buffer.alloc(100 * 1024, 0x62) },
    { name: "extra.js", content: Buffer.alloc(100 * 1024, 0x63) },
  ]);
  await assert.rejects(
    () => validatePluginBundleBytes(overAgg, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_DECOMPRESSED_SIZE_EXCEEDED" },
  );

  // Compressed size > 384 KiB rejected immediately.
  await assert.rejects(
    () => validatePluginBundleBytes(Buffer.alloc(385 * 1024, 0x1f), { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_COMPRESSED_SIZE_EXCEEDED" },
  );

  // > 20 files rejected.
  const manyFiles = [
    { name: "manifest.json", content: validManifest },
    { name: "backend.js", content: validBackend },
    ...Array.from({ length: 19 }, (_, i) => ({ name: `f${i}.js`, content: "x" })),
  ];
  await assert.rejects(
    () => validatePluginBundleBytes(makeTarGz(manyFiles), { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_FILE_COUNT_EXCEEDED" },
  );

  // Unexpected stray file rejected.
  const extraFile = makeTarGz([
    { name: "manifest.json", content: validManifest },
    { name: "backend.js", content: validBackend },
    { name: ".env", content: "SECRET=1" },
  ]);
  await assert.rejects(
    () => validatePluginBundleBytes(extraFile, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_UNEXPECTED_FILE" },
  );

  // Symlink entry rejected.
  const symlinkTar = makeTarGz([
    { name: "manifest.json", content: validManifest },
    { name: "backend.js", content: validBackend },
    { name: "link.js", typeFlag: "2", linkName: "/etc/passwd" },
  ]);
  await assert.rejects(
    () => validatePluginBundleBytes(symlinkTar, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_UNSUPPORTED_ENTRY" },
  );

  // Path traversal rejected.
  const traversalTar = makeTarGz([
    { rawName: "../manifest.json", content: validManifest },
    { name: "backend.js", content: validBackend },
  ]);
  await assert.rejects(
    () => validatePluginBundleBytes(traversalTar, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_INVALID_PATH" },
  );

  // Duplicate path collision rejected.
  const dupTar = makeTarGz([
    { name: "manifest.json", content: validManifest },
    { rawName: "./manifest.json", content: validManifest },
    { name: "backend.js", content: validBackend },
  ]);
  await assert.rejects(
    () => validatePluginBundleBytes(dupTar, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_PATH_COLLISION" },
  );

  // Corrupt gzip rejected.
  await assert.rejects(
    () => validatePluginBundleBytes(Buffer.from("not-a-gzip"), { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_INVALID_ARCHIVE" },
  );

  // Truncated tar rejected.
  const truncated = makeTarGz(
    [
      { name: "manifest.json", content: validManifest },
      { name: "backend.js", content: validBackend },
    ],
    { truncateEnd: true },
  );
  await assert.rejects(
    () => validatePluginBundleBytes(truncated, { expectedVersion: "0.2.0" }),
    { code: "BUNDLE_INVALID_ARCHIVE" },
  );

  // Wrong slug / version / capabilities / allowedHosts / public route rejected.
  const badVariants = [
    ["BUNDLE_ID_MISMATCH", validManifestObj({ id: "wrong-slug" })],
    ["BUNDLE_VERSION_MISMATCH", validManifestObj({ version: "0.2.1" })],
    [
      "BUNDLE_CAPABILITY_MISMATCH",
      validManifestObj({ capabilities: ["admin.editor-draft:read", "admin.editor-draft:patch", "content:write"] }),
    ],
    ["BUNDLE_ALLOWED_HOSTS_NOT_EMPTY", validManifestObj({ allowedHosts: ["evil.example"] })],
    [
      "BUNDLE_PUBLIC_ROUTE_FORBIDDEN",
      validManifestObj({
        routes: [{ name: "admin", methods: ["POST"], public: true, permission: "content:edit_any" }],
      }),
    ],
    [
      "BUNDLE_DECLARED_ACCESS_MISMATCH",
      validManifestObj({ declaredAccess: { admin: { editorDraftRead: {}, editorDraftPatch: {} }, content: { write: {} } } }),
    ],
  ];
  for (const [expectedCode, manifestObj] of badVariants) {
    const archive = makeTarGz([
      { name: "manifest.json", content: JSON.stringify(manifestObj) },
      { name: "backend.js", content: validBackend },
    ]);
    await assert.rejects(
      () => validatePluginBundleBytes(archive, { expectedVersion: "0.2.0" }),
      { code: expectedCode },
      expectedCode,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Offline mock PLC + ATProto PDS: publish, retry, conflicts, and failures
// ---------------------------------------------------------------------------
test("EmDash Registry PDS probe, fresh publish, retry with mtime drift, conflict, and failure handling", async () => {
  const version = "0.2.0";
  const manifestJson = JSON.stringify(validManifestObj({ version }));
  const backendJs = 'export default { id: "dinkus-canvas", ok: true };\n';

  // Two tarballs built from identical source at different seconds (different outer gzip bytes, identical inner files).
  const bundleRun1 = makeTarGz([
    { name: "manifest.json", content: manifestJson, mtime: 1700000100 },
    { name: "backend.js", content: backendJs, mtime: 1700000100 },
  ]);
  const bundleRun2 = makeTarGz([
    { name: "manifest.json", content: manifestJson, mtime: 1700000900 },
    { name: "backend.js", content: backendJs, mtime: 1700000900 },
  ]);
  const conflictingBundle = makeTarGz([
    { name: "manifest.json", content: manifestJson, mtime: 1700000900 },
    { name: "backend.js", content: 'export default { id: "dinkus-canvas", ok: false };\n', mtime: 1700000900 },
  ]);

  assert.notEqual(computeSha256Hex(bundleRun1), computeSha256Hex(bundleRun2));
  const validatedRun1 = await validatePluginBundleBytes(bundleRun1, { expectedVersion: version });
  const validatedRun2 = await validatePluginBundleBytes(bundleRun2, { expectedVersion: version });
  const expectedBuilderId = `https://github.com/${EXPECTED_GITHUB_REPO}/.github/workflows/release.yml@refs/tags/v${version}`;

  let currentRecord = null;
  let currentBlob = null;
  let forceRecordStatus = null;
  let forceRecordBody = null;
  let forceBlobStatus = null;
  let transientFailuresLeft = 0;

  const pds = await startMockServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/xrpc/com.atproto.repo.getRecord") {
      if (transientFailuresLeft > 0) {
        transientFailuresLeft--;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "UpstreamUnavailable" }));
        return;
      }
      if (forceRecordStatus !== null) {
        res.writeHead(forceRecordStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify(forceRecordBody ?? { error: "Forced" }));
        return;
      }
      if (!currentRecord) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "RecordNotFound", message: "Could not locate record" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(currentRecord));
      return;
    }
    if (u.pathname === "/xrpc/com.atproto.sync.getBlob") {
      if (forceBlobStatus !== null) {
        res.writeHead(forceBlobStatus);
        res.end("blob error");
        return;
      }
      if (!currentBlob) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(currentBlob);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // A. Absent record before first publish.
    const probeAbsent = await probePdsRelease({
      did: EXPECTED_PUBLISHER_DID,
      slug: EXPECTED_PLUGIN_SLUG,
      version,
      pdsUrl: pds.url,
      retryDelaysMs: [5, 5],
    });
    assert.equal(probeAbsent.state, "absent");

    // B. Transient 503 recovers cleanly on retry.
    transientFailuresLeft = 1;
    const probeRecovered = await probePdsRelease({
      did: EXPECTED_PUBLISHER_DID,
      slug: EXPECTED_PLUGIN_SLUG,
      version,
      pdsUrl: pds.url,
      retryDelaysMs: [5, 5],
    });
    assert.equal(probeRecovered.state, "absent");

    // C. Fresh publish lands exact bundleRun1 -> verifies cleanly.
    currentRecord = makePdsReleaseRecord({ version, blobBytes: bundleRun1 });
    currentBlob = bundleRun1;
    const verifiedFresh = await verifyPublishedPdsRelease({
      did: EXPECTED_PUBLISHER_DID,
      slug: EXPECTED_PLUGIN_SLUG,
      version,
      pdsUrl: pds.url,
      expectedBuilderId,
      expectedArtifact: validatedRun1,
      mode: "fresh",
      retryDelaysMs: [5, 5],
    });
    assert.equal(verifiedFresh.status, "published");
    assert.equal(verifiedFresh.slug, EXPECTED_PLUGIN_SLUG);
    assert.equal(verifiedFresh.version, version);
    assert.equal(verifiedFresh.checksum, validatedRun1.multihash);

    // D. Retry after partial success (run 2 rebuilt bundleRun2 with different mtime,
    //    same inner files, PDS still holds bundleRun1) -> verifies inner files + attestation & skips safely!
    let attestedBlobBytes = null;
    const verifiedRetry = await verifyPublishedPdsRelease({
      did: EXPECTED_PUBLISHER_DID,
      slug: EXPECTED_PLUGIN_SLUG,
      version,
      pdsUrl: pds.url,
      expectedBuilderId,
      expectedArtifact: validatedRun2,
      mode: "retry",
      verifyAttestation: async (blobBytes) => {
        attestedBlobBytes = blobBytes;
      },
      retryDelaysMs: [5, 5],
    });
    assert.equal(verifiedRetry.status, "already-published");
    assert.ok(attestedBlobBytes && attestedBlobBytes.equals(bundleRun1));

    // E. Retry with FAILED attestation -> fails closed!
    await assert.rejects(
      () =>
        verifyPublishedPdsRelease({
          did: EXPECTED_PUBLISHER_DID,
          slug: EXPECTED_PLUGIN_SLUG,
          version,
          pdsUrl: pds.url,
          expectedBuilderId,
          expectedArtifact: validatedRun2,
          mode: "retry",
          verifyAttestation: async () => {
            throw new Error("gh attestation verify failed: signer mismatch");
          },
          retryDelaysMs: [5, 5],
        }),
      /signer mismatch/,
    );

    // F. Conflicting immutable artifact on retry (PDS holds conflictingBundle!) -> fails closed!
    currentRecord = makePdsReleaseRecord({ version, blobBytes: conflictingBundle });
    currentBlob = conflictingBundle;
    await assert.rejects(
      () =>
        verifyPublishedPdsRelease({
          did: EXPECTED_PUBLISHER_DID,
          slug: EXPECTED_PLUGIN_SLUG,
          version,
          pdsUrl: pds.url,
          expectedBuilderId,
          expectedArtifact: validatedRun2,
          mode: "retry",
          retryDelaysMs: [5, 5],
        }),
      { code: "CONFLICTING_IMMUTABLE_ARTIFACT" },
    );

    // G. Blob tampering (PDS serves different bytes than record checksum) -> fails closed!
    currentRecord = makePdsReleaseRecord({ version, blobBytes: bundleRun1 });
    currentBlob = Buffer.from(bundleRun1);
    currentBlob[currentBlob.byteLength - 1] ^= 0xff;
    await assert.rejects(
      () =>
        verifyPublishedPdsRelease({
          did: EXPECTED_PUBLISHER_DID,
          slug: EXPECTED_PLUGIN_SLUG,
          version,
          pdsUrl: pds.url,
          expectedBuilderId,
          expectedArtifact: validatedRun1,
          mode: "fresh",
          retryDelaysMs: [5, 5],
        }),
      { code: "PDS_BLOB_CHECKSUM_MISMATCH" },
    );

    // H. Wrong provenance builderId / wrong sourceRepository / wrong slug -> fails closed!
    currentBlob = bundleRun1;
    currentRecord = makePdsReleaseRecord({
      version,
      blobBytes: bundleRun1,
      builderId: "https://github.com/attacker/canvas/.github/workflows/release.yml@refs/tags/v0.2.0",
    });
    await assert.rejects(
      () =>
        verifyPublishedPdsRelease({
          did: EXPECTED_PUBLISHER_DID,
          slug: EXPECTED_PLUGIN_SLUG,
          version,
          pdsUrl: pds.url,
          expectedBuilderId,
          expectedArtifact: validatedRun1,
          mode: "fresh",
          retryDelaysMs: [5, 5],
        }),
      { code: "PDS_PROVENANCE_MISMATCH" },
    );

    currentRecord = makePdsReleaseRecord({
      version,
      blobBytes: bundleRun1,
      sourceRepository: "https://github.com/attacker/canvas",
    });
    await assert.rejects(
      () =>
        verifyPublishedPdsRelease({
          did: EXPECTED_PUBLISHER_DID,
          slug: EXPECTED_PLUGIN_SLUG,
          version,
          pdsUrl: pds.url,
          expectedBuilderId,
          expectedArtifact: validatedRun1,
          mode: "fresh",
          retryDelaysMs: [5, 5],
        }),
      { code: "PDS_PROVENANCE_MISMATCH" },
    );

    // I. Auth error (401/403), ambiguous 400 error, exhausted 500 -> fail closed!
    forceRecordStatus = 403;
    forceRecordBody = { error: "Forbidden" };
    await assert.rejects(
      () => probePdsRelease({ did: EXPECTED_PUBLISHER_DID, slug: EXPECTED_PLUGIN_SLUG, version, pdsUrl: pds.url, retryDelaysMs: [5] }),
      { code: "PDS_AUTH_ERROR" },
    );

    forceRecordStatus = 400;
    forceRecordBody = { error: "InvalidRequest" };
    await assert.rejects(
      () => probePdsRelease({ did: EXPECTED_PUBLISHER_DID, slug: EXPECTED_PLUGIN_SLUG, version, pdsUrl: pds.url, retryDelaysMs: [5] }),
      { code: "PDS_PROBE_AMBIGUOUS" },
    );

    forceRecordStatus = 500;
    forceRecordBody = { error: "InternalServerError" };
    await assert.rejects(
      () => probePdsRelease({ did: EXPECTED_PUBLISHER_DID, slug: EXPECTED_PLUGIN_SLUG, version, pdsUrl: pds.url, retryDelaysMs: [5] }),
      { code: "TRANSPORT_ERROR" },
    );
    forceRecordStatus = null;

    // J. CLI verify-pds-release.mjs end-to-end against mock PDS (probe + verify).
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-pds-cli-"));
    try {
      const metaPath = path.join(tempDir, "bundle-meta.json");
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          slug: EXPECTED_PLUGIN_SLUG,
          version,
          publisherDid: EXPECTED_PUBLISHER_DID,
          compressedBytes: validatedRun1.compressedBytes,
          multihash: validatedRun1.multihash,
          files: validatedRun1.files,
        }),
      );
      currentRecord = makePdsReleaseRecord({ version, blobBytes: bundleRun1 });
      currentBlob = bundleRun1;
      const { stdout: probeCliOut } = await execFileAsync(
        process.execPath,
        [path.join(scriptsDir, "verify-pds-release.mjs"), "--mode", "probe", "--meta", metaPath],
        {
          encoding: "utf8",
          env: { ...process.env, PDS_URL: pds.url, ALLOW_INSECURE_PDS: "true" },
        },
      );
      assert.match(probeCliOut, /state=present/);

      const { stdout: verifyCliOut } = await execFileAsync(
        process.execPath,
        [path.join(scriptsDir, "verify-pds-release.mjs"), "--mode", "verify", "--meta", metaPath],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PDS_URL: pds.url,
            ALLOW_INSECURE_PDS: "true",
            ALREADY_PUBLISHED: "false",
            ACTION_OUTCOME: "success",
            ACTION_STATE: "published",
            ACTION_RELEASE_URI: currentRecord.uri,
            EXPECTED_BUILDER: expectedBuilderId,
          },
        },
      );
      assert.match(verifyCliOut, /Verified EmDash Registry release \(published\)/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  } finally {
    await pds.close();
  }
});

// ---------------------------------------------------------------------------
// 4. PLC DID resolution & release-action outcome fail-closed tests
// ---------------------------------------------------------------------------
test("resolvePdsEndpoint enforces HTTPS and DID identity; evaluatePublishActionOutcome rejects unapproved/failed states", async () => {
  let docResponse = null;
  const plc = await startMockServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(docResponse));
  });
  try {
    docResponse = {
      id: EXPECTED_PUBLISHER_DID,
      service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }],
    };
    const resolved = await resolvePdsEndpoint(EXPECTED_PUBLISHER_DID, {
      plcDirectoryUrl: plc.url,
      retryDelaysMs: [5],
    });
    assert.equal(resolved, "https://pds.example.com");

    // Non-HTTPS serviceEndpoint rejected fail-closed!
    docResponse = {
      id: EXPECTED_PUBLISHER_DID,
      service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "http://insecure.example.com" }],
    };
    await assert.rejects(
      () => resolvePdsEndpoint(EXPECTED_PUBLISHER_DID, { plcDirectoryUrl: plc.url, retryDelaysMs: [5] }),
      { code: "INSECURE_PDS_ENDPOINT" },
    );

    // DID document mismatch rejected!
    docResponse = {
      id: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz",
      service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }],
    };
    await assert.rejects(
      () => resolvePdsEndpoint(EXPECTED_PUBLISHER_DID, { plcDirectoryUrl: plc.url, retryDelaysMs: [5] }),
      { code: "DID_RESOLUTION_FAILED" },
    );
  } finally {
    await plc.close();
  }

  const expectedUri = `at://${EXPECTED_PUBLISHER_DID}/${RELEASE_COLLECTION}/${EXPECTED_PLUGIN_SLUG}:0.2.0`;

  // awaiting_approval must NEVER pass silently.
  assert.throws(
    () =>
      evaluatePublishActionOutcome({
        alreadyPublished: false,
        actionOutcome: "success",
        actionState: "awaiting_approval",
        expectedReleaseUri: expectedUri,
      }),
    { code: "RELEASE_AWAITING_APPROVAL" },
  );

  // Auth/config/policy failures fail closed immediately.
  for (const reason of ["WORKLOAD_NOT_ALLOWED", "PACKAGE_PROFILE_REQUIRED", "REJECTED", "CONFLICT"]) {
    assert.throws(
      () =>
        evaluatePublishActionOutcome({
          alreadyPublished: false,
          actionOutcome: "failure",
          actionState: "failed",
          actionReasonCode: reason,
          expectedReleaseUri: expectedUri,
        }),
      { code: "RELEASE_ACTION_FAILED" },
      reason,
    );
  }

  // Wrong release URI fails closed.
  assert.throws(
    () =>
      evaluatePublishActionOutcome({
        alreadyPublished: false,
        actionOutcome: "success",
        actionState: "published",
        actionReleaseUri: `at://${EXPECTED_PUBLISHER_DID}/${RELEASE_COLLECTION}/other-plugin:0.2.0`,
        expectedReleaseUri: expectedUri,
      }),
    { code: "RELEASE_URI_MISMATCH" },
  );

  // POLL_TIMEOUT permits PDS recovery ONLY if PDS proves exact fresh artifact landed.
  const recovery = evaluatePublishActionOutcome({
    alreadyPublished: false,
    actionOutcome: "failure",
    actionReasonCode: "POLL_TIMEOUT",
    expectedReleaseUri: expectedUri,
  });
  assert.equal(recovery.mode, "fresh");
  assert.equal(recovery.allowPdsRecovery, true);
});

// ---------------------------------------------------------------------------
// 5. Offline mock npm registry + combined partial-success matrix
// ---------------------------------------------------------------------------
test("npm probe/plan and combined partial-success retry matrix handle duplicates, conflicts, and failures safely", async () => {
  const sriGood = computeSha512Sri(Buffer.from("canvas-tarball-v0.2.0"));
  const sriConflict = computeSha512Sri(Buffer.from("canvas-tarball-v0.2.0-tampered"));
  const sha = "c".repeat(40);

  let npmStatus = 200;
  let npmDoc = {};
  const npmRegistry = await startMockServer((req, res) => {
    res.writeHead(npmStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify(npmDoc));
  });

  try {
    // 1. Absent version -> stable publishes to `latest`.
    npmStatus = 200;
    npmDoc = { name: EXPECTED_NPM_PACKAGE, "dist-tags": { latest: "0.1.1" }, versions: { "0.1.1": { version: "0.1.1" } } };
    const planLatest = await probeAndPlanNpmPublish({
      pkgVersion: "0.2.0",
      releaseMode: "stable",
      actualSri: sriGood,
      commitSha: sha,
      registryUrl: npmRegistry.url,
      retryDelaysMs: [5],
    });
    assert.deepEqual(planLatest, { action: "publish", status: "pending-publish", effectiveTag: "latest" });

    // 2. Monotonic dist-tag: older patch never moves `latest` backwards.
    npmDoc = { name: EXPECTED_NPM_PACKAGE, "dist-tags": { latest: "0.3.0" }, versions: {} };
    const planMaint = await probeAndPlanNpmPublish({
      pkgVersion: "0.2.1",
      releaseMode: "stable",
      actualSri: sriGood,
      commitSha: sha,
      registryUrl: npmRegistry.url,
      retryDelaysMs: [5],
    });
    assert.equal(planMaint.effectiveTag, "release-0.2");

    // 3. Idempotent retry when npm already published matching SRI + gitHead + attestation.
    npmDoc = {
      name: EXPECTED_NPM_PACKAGE,
      "dist-tags": { latest: "0.2.0" },
      versions: {
        "0.2.0": {
          version: "0.2.0",
          gitHead: sha,
          dist: { integrity: sriGood, attestations: { url: "https://registry.npmjs.org/-/npm/v1/attestations/@dinkuskit/canvas@0.2.0" } },
        },
      },
    };
    const planSkip = await probeAndPlanNpmPublish({
      pkgVersion: "0.2.0",
      releaseMode: "stable",
      actualSri: sriGood,
      commitSha: sha,
      registryUrl: npmRegistry.url,
      retryDelaysMs: [5],
    });
    assert.deepEqual(planSkip, { action: "skip", status: "already-published", distTag: "latest" });

    // 4. Conflicting immutable npm tarball SRI -> FAILS CLOSED!
    await assert.rejects(
      () =>
        probeAndPlanNpmPublish({
          pkgVersion: "0.2.0",
          releaseMode: "stable",
          actualSri: sriConflict,
          commitSha: sha,
          registryUrl: npmRegistry.url,
          retryDelaysMs: [5],
        }),
      { code: "CONFLICTING_IMMUTABLE_ARTIFACT" },
    );

    // 5. Conflicting gitHead -> FAILS CLOSED!
    await assert.rejects(
      () =>
        probeAndPlanNpmPublish({
          pkgVersion: "0.2.0",
          releaseMode: "stable",
          actualSri: sriGood,
          commitSha: "d".repeat(40),
          registryUrl: npmRegistry.url,
          retryDelaysMs: [5],
        }),
      { code: "CONFLICTING_IMMUTABLE_ARTIFACT" },
    );

    // 6. Existing npm version without attestation -> FAILS CLOSED!
    npmDoc.versions["0.2.0"].dist = { integrity: sriGood };
    await assert.rejects(
      () =>
        probeAndPlanNpmPublish({
          pkgVersion: "0.2.0",
          releaseMode: "stable",
          actualSri: sriGood,
          commitSha: sha,
          registryUrl: npmRegistry.url,
          retryDelaysMs: [5],
        }),
      { code: "NPM_ATTESTATION_MISSING" },
    );

    // 7. PACKAGE_ABSENT (404) & auth error (401) -> FAIL CLOSED!
    npmStatus = 404;
    await assert.rejects(
      () =>
        probeAndPlanNpmPublish({
          pkgVersion: "0.2.0",
          releaseMode: "stable",
          actualSri: sriGood,
          commitSha: sha,
          registryUrl: npmRegistry.url,
          retryDelaysMs: [5],
        }),
      { code: "PACKAGE_ABSENT" },
    );

    npmStatus = 401;
    await assert.rejects(
      () =>
        probeAndPlanNpmPublish({
          pkgVersion: "0.2.0",
          releaseMode: "stable",
          actualSri: sriGood,
          commitSha: sha,
          registryUrl: npmRegistry.url,
          retryDelaysMs: [5],
        }),
      { code: "NPM_AUTH_ERROR" },
    );
  } finally {
    await npmRegistry.close();
  }
});

// ---------------------------------------------------------------------------
// 6. Combined partial-success retry matrix & release-gate.mjs CLI dry-run
// ---------------------------------------------------------------------------
test("combined partial-success retry matrix across npm and EmDash Registry + release-gate CLI", async () => {
  const version = "0.2.0";
  const sha = "e".repeat(40);
  const npmSri = computeSha512Sri(Buffer.from("canvas-npm-0.2.0"));
  const manifestJson = JSON.stringify(validManifestObj({ version }));
  const backendJs = 'export default { id: "dinkus-canvas", v: 2 };\n';
  const bundleV1 = makeTarGz([
    { name: "manifest.json", content: manifestJson, mtime: 1700001000 },
    { name: "backend.js", content: backendJs, mtime: 1700001000 },
  ]);
  const bundleV2 = makeTarGz([
    { name: "manifest.json", content: manifestJson, mtime: 1700002000 },
    { name: "backend.js", content: backendJs, mtime: 1700002000 },
  ]);
  const validatedV2 = await validatePluginBundleBytes(bundleV2, { expectedVersion: version });
  const expectedBuilderId = `https://github.com/${EXPECTED_GITHUB_REPO}/.github/workflows/release.yml@refs/tags/v${version}`;

  let npmPublished = false;
  let registryPublished = false;
  const mockServer = await startMockServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === `/${encodeURIComponent(EXPECTED_NPM_PACKAGE)}`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: EXPECTED_NPM_PACKAGE,
          "dist-tags": { latest: npmPublished ? version : "0.1.1" },
          versions: npmPublished
            ? {
                [version]: {
                  version,
                  gitHead: sha,
                  dist: { integrity: npmSri, attestations: { url: "https://registry.npmjs.org/-/npm/v1/attestations/ok" } },
                },
              }
            : {},
        }),
      );
      return;
    }
    if (u.pathname === "/xrpc/com.atproto.repo.getRecord") {
      if (!registryPublished) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "RecordNotFound" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(makePdsReleaseRecord({ version, blobBytes: bundleV1 })));
      return;
    }
    if (u.pathname === "/xrpc/com.atproto.sync.getBlob") {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(bundleV1);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // Scenario A: Partial success (npm already published, EmDash Registry absent) -> npm skips, Registry needs publish.
    npmPublished = true;
    registryPublished = false;
    const npmA = await probeAndPlanNpmPublish({
      pkgVersion: version,
      releaseMode: "stable",
      actualSri: npmSri,
      commitSha: sha,
      registryUrl: mockServer.url,
      retryDelaysMs: [5],
    });
    const regA = await probePdsRelease({
      did: EXPECTED_PUBLISHER_DID,
      slug: EXPECTED_PLUGIN_SLUG,
      version,
      pdsUrl: mockServer.url,
      retryDelaysMs: [5],
    });
    assert.equal(npmA.action, "skip");
    assert.equal(regA.state, "absent");

    // Scenario B: Partial success (npm absent, EmDash Registry already published) -> npm publishes, Registry skips & verifies!
    npmPublished = false;
    registryPublished = true;
    const npmB = await probeAndPlanNpmPublish({
      pkgVersion: version,
      releaseMode: "stable",
      actualSri: npmSri,
      commitSha: sha,
      registryUrl: mockServer.url,
      retryDelaysMs: [5],
    });
    const regB = await probePdsRelease({
      did: EXPECTED_PUBLISHER_DID,
      slug: EXPECTED_PLUGIN_SLUG,
      version,
      pdsUrl: mockServer.url,
      retryDelaysMs: [5],
    });
    assert.equal(npmB.action, "publish");
    assert.equal(npmB.effectiveTag, "latest");
    assert.equal(regB.state, "present");
    const verifiedB = await verifyPublishedPdsRelease({
      did: EXPECTED_PUBLISHER_DID,
      slug: EXPECTED_PLUGIN_SLUG,
      version,
      pdsUrl: mockServer.url,
      expectedBuilderId,
      expectedArtifact: validatedV2,
      mode: "retry",
      verifyAttestation: async () => {},
      retryDelaysMs: [5],
    });
    assert.equal(verifiedB.status, "already-published");

    // Scenario C: Both already published -> both idempotently skip after immutable verification.
    npmPublished = true;
    registryPublished = true;
    const npmC = await probeAndPlanNpmPublish({
      pkgVersion: version,
      releaseMode: "stable",
      actualSri: npmSri,
      commitSha: sha,
      registryUrl: mockServer.url,
      retryDelaysMs: [5],
    });
    assert.equal(npmC.action, "skip");
  } finally {
    await mockServer.close();
  }

  // CLI release-gate.mjs dry-run on current checkout succeeds without publishing; pull_request fails closed.
  const dryRunOut = execFileSync(process.execPath, [path.join(scriptsDir, "release-gate.mjs")], {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...process.env,
      EVENT_NAME: "workflow_dispatch",
      DISPATCH_ACTION: "dry-run",
      GITHUB_REPOSITORY_VAL: EXPECTED_GITHUB_REPO,
      REPO_VISIBILITY: "public",
      GITHUB_REF_VAL: "refs/heads/feat/registry-release-automation",
      GITHUB_SHA_VAL: sha,
    },
  });
  assert.match(dryRunOut, /dry_run=true publish_npm=false publish_registry=false/);

  assert.throws(() => {
    execFileSync(process.execPath, [path.join(scriptsDir, "release-gate.mjs")], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        EVENT_NAME: "pull_request",
        GITHUB_REPOSITORY_VAL: EXPECTED_GITHUB_REPO,
        REPO_VISIBILITY: "public",
        GITHUB_REF_VAL: "refs/pull/99/merge",
        GITHUB_SHA_VAL: sha,
      },
    });
  });
});
