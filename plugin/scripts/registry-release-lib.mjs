// Shared, fail-closed release automation logic for @dinkuskit/canvas (npm)
// and dinkus-canvas (EmDash Registry). Zero external runtime dependencies so
// both GitHub Actions jobs and offline mock/dry-run tests execute the same code.

import { createHash } from "node:crypto";
import { createGunzip } from "node:zlib";

export const EXPECTED_NPM_PACKAGE = "@dinkuskit/canvas";
export const EXPECTED_PLUGIN_SLUG = "dinkus-canvas";
export const EXPECTED_PUBLISHER_DID = "did:plc:ekk4pjmkh3k3ql2kfoex3qt4";
export const EXPECTED_GITHUB_REPO = "dinkuskit/canvas";
export const EXPECTED_REPO_URL = "https://github.com/dinkuskit/canvas";
export const EXPECTED_WORKFLOW_PATH = ".github/workflows/release.yml";
export const EXPECTED_CAPABILITIES = Object.freeze([
  "admin.editor-draft:read",
  "admin.editor-draft:patch",
]);
export const ALLOWED_BUNDLE_FILES = new Set(["manifest.json", "backend.js", "admin.js"]);

export const RELEASE_COLLECTION = "com.emdashcms.experimental.package.release";
export const RELEASE_EXTENSION_NSID = "com.emdashcms.experimental.package.releaseExtension";
export const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";

// Upstream hard limits from @emdash-cms/registry-verification/src/bundle-limits.ts
// plus Canvas's 120 KiB per-file soft headroom budget.
export const BUNDLE_LIMITS = Object.freeze({
  compressedBytes: 384 * 1024,
  aggregateFileBytes: 256 * 1024,
  hardFileBytes: 128 * 1024,
  softFileBytes: 120 * 1024,
  maxFileCount: 20,
  maxTarEntryCount: 32,
  decompressedBytes: 256 * 1024 + 32 * 512 + 20 * 511 + 2 * 512,
});

const TAR_BLOCK_BYTES = 512;
const TAR_END_BYTES = TAR_BLOCK_BYTES * 2;
const OCTAL_PATTERN = /^[0-7]+$/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;
const CANONICAL_STABLE_RE = /^\d+\.\d+\.\d+$/;
const CANONICAL_BETA_RE = /^\d+\.\d+\.\d+-beta\.\d+$/;
const PLC_DID_RE = /^did:plc:[a-z2-7]{24}$/;
const MULTIHASH_RE = /^b[a-z2-7]+$/;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export class ReleaseError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "ReleaseError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Strips JSONC comments and trailing commas without altering string contents. */
export function stripJsonc(source) {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      if (i < source.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i++;
          closed = true;
          break;
        }
        if (source[i] === "\n") out += "\n";
        i++;
      }
      if (!closed) {
        throw new ReleaseError("INVALID_JSONC", "Unterminated block comment in JSONC");
      }
      continue;
    }
    out += ch;
  }
  // Remove trailing commas outside strings before `}` or `]`.
  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

export function parsePluginManifestJsonc(source) {
  try {
    const parsed = JSON.parse(stripJsonc(source));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("manifest root must be an object");
    }
    return parsed;
  } catch (err) {
    if (err instanceof ReleaseError) throw err;
    throw new ReleaseError("INVALID_PLUGIN_MANIFEST", `Failed to parse emdash-plugin.jsonc: ${err.message}`);
  }
}

export function isCanonicalSemver(version) {
  return CANONICAL_STABLE_RE.test(version) || CANONICAL_BETA_RE.test(version);
}

export function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(version || "");
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    beta: m[4] === undefined ? null : Number(m[4]),
  };
}

export function compareSemver(a, b) {
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (a.beta === null && b.beta === null) return 0;
  if (a.beta === null) return 1;
  if (b.beta === null) return -1;
  return a.beta - b.beta;
}

export function computeSha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function computeSha512Sri(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/**
 * Computes ATProto / EmDash Registry base32lower SHA-256 multihash (`bciq...`).
 * Format: 'b' + base32lower(0x12, 0x20, sha256(bytes)).
 */
export function computeSha256Multihash(bytes) {
  const digest = createHash("sha256").update(bytes).digest();
  const mh = Buffer.concat([Buffer.from([0x12, 0x20]), digest]);
  let bits = 0;
  let val = 0;
  let encoded = "b";
  for (const byte of mh) {
    val = (val << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      encoded += BASE32_ALPHABET[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    encoded += BASE32_ALPHABET[(val << (5 - bits)) & 31];
  }
  return encoded;
}

/**
 * Validates the plugin manifest identity fields against Canvas's pinned expectations.
 */
export function validatePluginManifestIdentity(
  pluginManifest,
  {
    expectedSlug = EXPECTED_PLUGIN_SLUG,
    expectedPublisherDid = EXPECTED_PUBLISHER_DID,
    expectedRepoUrl = EXPECTED_REPO_URL,
  } = {},
) {
  if (!pluginManifest || typeof pluginManifest !== "object") {
    throw new ReleaseError("INVALID_PLUGIN_MANIFEST", "plugin/emdash-plugin.jsonc must be a JSON object.");
  }
  if (pluginManifest.slug !== expectedSlug) {
    throw new ReleaseError(
      "PLUGIN_IDENTITY_MISMATCH",
      `plugin/emdash-plugin.jsonc slug "${String(pluginManifest.slug)}" != expected "${expectedSlug}".`,
    );
  }
  if (typeof pluginManifest.publisher !== "string" || !PLC_DID_RE.test(pluginManifest.publisher)) {
    throw new ReleaseError(
      "PLUGIN_IDENTITY_MISMATCH",
      `plugin/emdash-plugin.jsonc publisher "${String(pluginManifest.publisher)}" is not a valid did:plc DID.`,
    );
  }
  if (pluginManifest.publisher !== expectedPublisherDid) {
    throw new ReleaseError(
      "PLUGIN_IDENTITY_MISMATCH",
      `plugin/emdash-plugin.jsonc publisher "${pluginManifest.publisher}" != expected "${expectedPublisherDid}".`,
    );
  }
  if (pluginManifest.repo !== expectedRepoUrl) {
    throw new ReleaseError(
      "PLUGIN_IDENTITY_MISMATCH",
      `plugin/emdash-plugin.jsonc repo "${String(pluginManifest.repo)}" != expected "${expectedRepoUrl}".`,
    );
  }
  return {
    slug: pluginManifest.slug,
    publisherDid: pluginManifest.publisher,
    repoUrl: pluginManifest.repo,
  };
}

/**
 * Fail-closed release gate for both npm (@dinkuskit/canvas) and EmDash Registry
 * (dinkus-canvas). Rejects pull_request/untrusted events, non-public repos on
 * publish, forks/wrong repositories, mismatched tag commits, non-canonical
 * SemVer, and misaligned root/plugin versions on tags/publishes.
 */
export function evaluateReleaseGate(input) {
  const {
    eventName = "",
    dispatchAction = "",
    repository = "",
    repositoryVisibility = "",
    ref = "",
    githubSha = "",
    tagCommit = "",
    headCommit = "",
    rootPkg,
    pluginPkg,
    pluginManifest,
    expectedRepo = EXPECTED_GITHUB_REPO,
    expectedRepoUrl = EXPECTED_REPO_URL,
    expectedNpmPackage = EXPECTED_NPM_PACKAGE,
    expectedSlug = EXPECTED_PLUGIN_SLUG,
    expectedPublisherDid = EXPECTED_PUBLISHER_DID,
  } = input;

  if (eventName !== "push" && eventName !== "workflow_dispatch") {
    throw new ReleaseError(
      "UNSUPPORTED_EVENT",
      `Unsupported trigger event "${eventName}"; expected push or workflow_dispatch.`,
    );
  }

  let isDryRun = false;
  if (eventName === "workflow_dispatch") {
    if (dispatchAction === "dry-run") {
      isDryRun = true;
    } else if (dispatchAction !== "retry-publish") {
      throw new ReleaseError(
        "INVALID_DISPATCH_ACTION",
        `Unsupported workflow_dispatch action "${dispatchAction}"; expected dry-run or retry-publish.`,
      );
    }
  }

  if (!isDryRun) {
    if (repositoryVisibility !== "public") {
      throw new ReleaseError(
        "NON_PUBLIC_REPOSITORY",
        `Repository visibility is "${repositoryVisibility}"; OIDC publishing requires a public repository.`,
      );
    }
    if (repository !== expectedRepo) {
      throw new ReleaseError(
        "UNTRUSTED_REPOSITORY",
        `Refusing to publish from repository "${repository}"; expected "${expectedRepo}".`,
      );
    }
  }

  if (!rootPkg || typeof rootPkg !== "object") {
    throw new ReleaseError("INVALID_PACKAGE", "Missing root package.json.");
  }
  if (rootPkg.name !== expectedNpmPackage) {
    throw new ReleaseError(
      "PACKAGE_IDENTITY_MISMATCH",
      `Root package.json name "${String(rootPkg.name)}" != expected "${expectedNpmPackage}".`,
    );
  }
  if (rootPkg.private === true) {
    throw new ReleaseError("PRIVATE_PACKAGE", "Refusing to release private root package.");
  }
  if (!pluginPkg || typeof pluginPkg !== "object") {
    throw new ReleaseError("INVALID_PLUGIN_PACKAGE", "Missing plugin/package.json.");
  }

  const identity = validatePluginManifestIdentity(pluginManifest, {
    expectedSlug,
    expectedPublisherDid,
    expectedRepoUrl,
  });

  const isTagRef = ref.startsWith("refs/tags/v");
  let targetVersion = "";
  if (isTagRef) {
    targetVersion = ref.slice("refs/tags/v".length);
    if (!githubSha || !tagCommit || !headCommit || tagCommit !== githubSha || headCommit !== githubSha) {
      throw new ReleaseError(
        "TAG_COMMIT_MISMATCH",
        `Tag commit mismatch: tag=${tagCommit}, head=${headCommit}, github.sha=${githubSha}`,
      );
    }
  } else if (isDryRun) {
    targetVersion = String(rootPkg.version || "");
  } else {
    throw new ReleaseError("TAG_REQUIRED", `Publish requires a v*.*.* tag ref; got "${ref}".`);
  }

  const isStable = CANONICAL_STABLE_RE.test(targetVersion);
  const isBeta = CANONICAL_BETA_RE.test(targetVersion);
  if (!isStable && !isBeta) {
    throw new ReleaseError(
      "INVALID_SEMVER",
      `Expected canonical X.Y.Z or X.Y.Z-beta.N SemVer; got "${targetVersion}".`,
    );
  }

  if (rootPkg.version !== targetVersion) {
    throw new ReleaseError(
      "VERSION_MISMATCH",
      `package.json version (${String(rootPkg.version)}) != target version (${targetVersion}).`,
    );
  }

  const pluginPkgVersion = String(pluginPkg.version || "");
  if (!isCanonicalSemver(pluginPkgVersion)) {
    throw new ReleaseError(
      "INVALID_PLUGIN_SEMVER",
      `plugin/package.json version "${pluginPkgVersion}" is not canonical SemVer.`,
    );
  }
  if (pluginManifest.version !== undefined && pluginManifest.version !== pluginPkgVersion) {
    throw new ReleaseError(
      "PLUGIN_MANIFEST_VERSION_MISMATCH",
      `plugin/emdash-plugin.jsonc version (${String(pluginManifest.version)}) != plugin/package.json version (${pluginPkgVersion}).`,
    );
  }

  const warnings = [];
  let pluginTargetVersion = targetVersion;
  if (isTagRef || !isDryRun) {
    if (pluginPkgVersion !== targetVersion) {
      throw new ReleaseError(
        "PLUGIN_VERSION_MISMATCH",
        `plugin/package.json version (${pluginPkgVersion}) != target release version (${targetVersion}). Align package.json and plugin/package.json before tagging v${targetVersion}.`,
      );
    }
  } else if (pluginPkgVersion !== targetVersion) {
    pluginTargetVersion = pluginPkgVersion;
    warnings.push(
      `Dry-run on non-tag ref "${ref}": root package.json (${targetVersion}) and plugin/package.json (${pluginPkgVersion}) differ; both must match X.Y.Z before tagging vX.Y.Z.`,
    );
  }

  const releaseMode = isBeta ? "beta" : "stable";
  const plannedDistTag = releaseMode === "beta" ? "beta" : "latest";
  const publishNpm = !isDryRun;
  // Stable vX.Y.Z tags publish dinkus-canvas to the EmDash Registry.
  // Beta vX.Y.Z-beta.N tags keep existing npm --tag beta behavior and never publish
  // prereleases onto the stable dinkus-canvas Registry listing.
  const publishRegistry = !isDryRun && releaseMode === "stable";

  return {
    eventName,
    dispatchAction,
    isDryRun,
    isTagRef,
    targetVersion,
    pluginTargetVersion,
    releaseMode,
    plannedDistTag,
    publishNpm,
    publishRegistry,
    versionAligned: rootPkg.version === pluginPkgVersion,
    npmPackage: expectedNpmPackage,
    pluginSlug: identity.slug,
    publisherDid: identity.publisherDid,
    repoUrl: identity.repoUrl,
    warnings,
  };
}

/** Decompresses gzip bytes with a hard decompressed byte ceiling. */
async function gunzipBounded(compressedBytes, maxDecompressedBytes) {
  return new Promise((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(err);
    };

    gunzip.on("data", (chunk) => {
      total += chunk.byteLength;
      if (total > maxDecompressedBytes) {
        fail(
          new ReleaseError(
            "BUNDLE_DECOMPRESSED_SIZE_EXCEEDED",
            `Decompressed plugin bundle exceeds upstream limit (${maxDecompressedBytes} bytes).`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on("error", () => {
      fail(new ReleaseError("BUNDLE_INVALID_ARCHIVE", "Plugin bundle is not valid gzip data."));
    });

    gunzip.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    gunzip.end(compressedBytes);
  });
}

function isZeroBlock(block) {
  if (block.byteLength !== TAR_BLOCK_BYTES) return false;
  for (let i = 0; i < block.byteLength; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readOctal(field) {
  const text = new TextDecoder().decode(field).replaceAll("\0", "").trim();
  if (!OCTAL_PATTERN.test(text)) return null;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) ? value : null;
}

function validTarChecksum(header) {
  const expected = readOctal(header.subarray(148, 156));
  if (expected === null) return false;
  let actual = 0;
  for (let i = 0; i < header.length; i++) {
    actual += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  return actual === expected;
}

function readTarString(field) {
  const terminator = field.indexOf(0);
  const end = terminator === -1 ? field.length : terminator;
  if (terminator !== -1) {
    for (let i = terminator + 1; i < field.length; i++) {
      if (field[i] !== 0) return null;
    }
  }
  try {
    return UTF8_DECODER.decode(field.subarray(0, end));
  } catch {
    return null;
  }
}

function hasControlCharacter(value) {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && (cp <= 0x1f || cp === 0x7f)) return true;
  }
  return false;
}

function normalizeTarPath(raw, isDirectory) {
  if (
    raw.includes("\\") ||
    raw.startsWith("/") ||
    WINDOWS_DRIVE_PATTERN.test(raw) ||
    hasControlCharacter(raw) ||
    raw.endsWith("/") !== isDirectory
  ) {
    throw new ReleaseError("BUNDLE_INVALID_PATH", `Plugin bundle contains unsafe path "${raw}".`);
  }
  const parts = raw.split("/");
  if (isDirectory) parts.pop();
  const normalized = [];
  for (const part of parts) {
    if (part === ".") continue;
    if (part === "" || part === "..") {
      throw new ReleaseError("BUNDLE_INVALID_PATH", `Plugin bundle contains unsafe path "${raw}".`);
    }
    normalized.push(part.normalize("NFC"));
  }
  if (normalized.length === 0) {
    throw new ReleaseError("BUNDLE_INVALID_PATH", `Plugin bundle contains malformed path "${raw}".`);
  }
  return normalized.join("/");
}

function parseTarStrict(tarBytes, limits) {
  if (tarBytes.byteLength < TAR_END_BYTES || tarBytes.byteLength % TAR_BLOCK_BYTES !== 0) {
    throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", "Plugin bundle is not a valid USTAR archive.");
  }

  const files = new Map();
  const rawPaths = new Set();
  const normalizedPaths = new Set();
  let offset = 0;
  let fileCount = 0;
  let entryCount = 0;
  let totalFileBytes = 0;
  let ended = false;

  while (offset + TAR_BLOCK_BYTES <= tarBytes.byteLength) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (isZeroBlock(header)) {
      if (!isZeroBlock(tarBytes.subarray(offset + TAR_BLOCK_BYTES, offset + TAR_END_BYTES))) {
        throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", "Truncated tar end-of-archive marker.");
      }
      for (let i = offset + TAR_END_BYTES; i < tarBytes.byteLength; i++) {
        if (tarBytes[i] !== 0) {
          throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", "Trailing non-zero bytes after tar archive.");
        }
      }
      ended = true;
      break;
    }

    if (!validTarChecksum(header)) {
      throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", "Invalid tar header checksum.");
    }

    entryCount += 1;
    if (entryCount > limits.maxTarEntryCount) {
      throw new ReleaseError(
        "BUNDLE_TAR_ENTRY_COUNT_EXCEEDED",
        `Plugin bundle has ${entryCount} tar entries; upstream limit is ${limits.maxTarEntryCount}.`,
      );
    }

    const name = readTarString(header.subarray(0, 100));
    const prefix = readTarString(header.subarray(345, 500));
    if (name === null || prefix === null || name.length === 0) {
      throw new ReleaseError("BUNDLE_INVALID_PATH", "Plugin bundle contains a malformed tar header path.");
    }
    const rawPath = prefix ? `${prefix}/${name}` : name;

    const typeFlag = header[156];
    const type = typeFlag === 0 ? "0" : String.fromCharCode(typeFlag);
    const isDirectory = type === "5";
    const normalizedPath = normalizeTarPath(rawPath, isDirectory);

    if (rawPaths.has(rawPath) || normalizedPaths.has(normalizedPath)) {
      throw new ReleaseError(
        "BUNDLE_PATH_COLLISION",
        `Plugin bundle contains duplicate or colliding path "${normalizedPath}".`,
      );
    }
    rawPaths.add(rawPath);
    normalizedPaths.add(normalizedPath);

    const size = readOctal(header.subarray(124, 136));
    if (size === null || !Number.isSafeInteger(size)) {
      throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", `Invalid tar entry size for "${normalizedPath}".`);
    }
    const bodyStart = offset + TAR_BLOCK_BYTES;
    const paddedSize = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    const nextOffset = bodyStart + paddedSize;
    if (nextOffset > tarBytes.byteLength) {
      throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", `Truncated tar entry "${normalizedPath}".`);
    }

    if (isDirectory) {
      if (size !== 0) {
        throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", `Non-zero directory entry "${normalizedPath}".`);
      }
    } else if (type === "0") {
      fileCount += 1;
      if (fileCount > limits.maxFileCount) {
        throw new ReleaseError(
          "BUNDLE_FILE_COUNT_EXCEEDED",
          `Plugin bundle has ${fileCount} files; upstream limit is ${limits.maxFileCount}.`,
        );
      }
      if (size > limits.hardFileBytes) {
        throw new ReleaseError(
          "BUNDLE_FILE_SIZE_EXCEEDED",
          `File "${normalizedPath}" is ${size} bytes; upstream hard limit is ${limits.hardFileBytes} bytes (128 KiB).`,
        );
      }
      totalFileBytes += size;
      if (totalFileBytes > limits.aggregateFileBytes) {
        throw new ReleaseError(
          "BUNDLE_AGGREGATE_SIZE_EXCEEDED",
          `Aggregate file contents (${totalFileBytes} bytes) exceed upstream hard limit (${limits.aggregateFileBytes} bytes / 256 KiB).`,
        );
      }
      files.set(normalizedPath, Buffer.from(tarBytes.subarray(bodyStart, bodyStart + size)));
    } else {
      throw new ReleaseError(
        "BUNDLE_UNSUPPORTED_ENTRY",
        `Plugin bundle contains unsupported tar entry type "${type}" for "${normalizedPath}".`,
      );
    }
    offset = nextOffset;
  }

  if (!ended) {
    throw new ReleaseError("BUNDLE_INVALID_ARCHIVE", "Tar archive missing end-of-archive zero blocks.");
  }

  return { files, fileCount, tarEntryCount: entryCount, aggregateFileBytes: totalFileBytes };
}

/**
 * Validates the actual EmDash plugin `.tar.gz` archive against upstream hard
 * limits, Canvas's 120 KiB per-file soft headroom budget, allowed files, and
 * full manifest identity / capability / route / editor-panel invariants.
 */
export async function validatePluginBundleBytes(
  compressedBytes,
  {
    expectedSlug = EXPECTED_PLUGIN_SLUG,
    expectedVersion,
    expectedCapabilities = EXPECTED_CAPABILITIES,
    enforceSoftLimit = true,
    limits = BUNDLE_LIMITS,
    allowedFiles = ALLOWED_BUNDLE_FILES,
  } = {},
) {
  const buf = Buffer.isBuffer(compressedBytes) ? compressedBytes : Buffer.from(compressedBytes);
  if (buf.byteLength < 1) {
    throw new ReleaseError("BUNDLE_EMPTY", "Plugin bundle archive is empty.");
  }
  if (buf.byteLength > limits.compressedBytes) {
    throw new ReleaseError(
      "BUNDLE_COMPRESSED_SIZE_EXCEEDED",
      `Compressed plugin bundle is ${buf.byteLength} bytes; upstream hard limit is ${limits.compressedBytes} bytes (384 KiB).`,
    );
  }

  const tarBytes = await gunzipBounded(buf, limits.decompressedBytes);
  const parsed = parseTarStrict(tarBytes, limits);

  const manifestBytes = parsed.files.get("manifest.json");
  if (!manifestBytes) {
    throw new ReleaseError("BUNDLE_MISSING_MANIFEST", "Plugin bundle is missing manifest.json.");
  }
  const backendBytes = parsed.files.get("backend.js");
  if (!backendBytes || backendBytes.byteLength === 0) {
    throw new ReleaseError("BUNDLE_MISSING_BACKEND", "Plugin bundle is missing non-empty backend.js.");
  }

  for (const name of parsed.files.keys()) {
    if (!allowedFiles.has(name)) {
      throw new ReleaseError(
        "BUNDLE_UNEXPECTED_FILE",
        `Plugin bundle contains unexpected file "${name}"; allowed: ${[...allowedFiles].sort().join(", ")}.`,
      );
    }
  }

  let largestFileName = "";
  let largestFileBytes = -1;
  const fileDigests = {};
  for (const name of [...parsed.files.keys()].sort()) {
    const fileBuf = parsed.files.get(name);
    if (fileBuf.byteLength > largestFileBytes) {
      largestFileBytes = fileBuf.byteLength;
      largestFileName = name;
    }
    if (enforceSoftLimit && fileBuf.byteLength > limits.softFileBytes) {
      throw new ReleaseError(
        "BUNDLE_SOFT_HEADROOM_EXCEEDED",
        `File "${name}" is ${fileBuf.byteLength} bytes, exceeding Canvas soft headroom budget of ${limits.softFileBytes} bytes (120 KiB; hard limit ${limits.hardFileBytes} bytes).`,
      );
    }
    fileDigests[name] = {
      bytes: fileBuf.byteLength,
      sha256: computeSha256Hex(fileBuf),
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(UTF8_DECODER.decode(manifestBytes));
  } catch {
    throw new ReleaseError("BUNDLE_INVALID_MANIFEST", "Bundle manifest.json is not valid UTF-8 JSON.");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new ReleaseError("BUNDLE_INVALID_MANIFEST", "Bundle manifest.json must be a JSON object.");
  }

  if (manifest.id !== expectedSlug) {
    throw new ReleaseError(
      "BUNDLE_ID_MISMATCH",
      `Bundle manifest.id "${String(manifest.id)}" != expected "${expectedSlug}".`,
    );
  }
  if (typeof manifest.version !== "string" || !isCanonicalSemver(manifest.version)) {
    throw new ReleaseError(
      "BUNDLE_INVALID_VERSION",
      `Bundle manifest.version "${String(manifest.version)}" is not canonical SemVer.`,
    );
  }
  if (expectedVersion !== undefined && manifest.version !== expectedVersion) {
    throw new ReleaseError(
      "BUNDLE_VERSION_MISMATCH",
      `Bundle manifest.version "${manifest.version}" != expected "${expectedVersion}".`,
    );
  }

  if (!Array.isArray(manifest.capabilities)) {
    throw new ReleaseError("BUNDLE_INVALID_CAPABILITIES", "Bundle manifest.capabilities must be an array.");
  }
  const actualCaps = [...manifest.capabilities].sort();
  const expectedCaps = [...expectedCapabilities].sort();
  if (
    actualCaps.length !== expectedCaps.length ||
    actualCaps.some((cap, idx) => cap !== expectedCaps[idx])
  ) {
    throw new ReleaseError(
      "BUNDLE_CAPABILITY_MISMATCH",
      `Bundle capabilities [${actualCaps.join(", ")}] != expected [${expectedCaps.join(", ")}].`,
    );
  }

  if (!Array.isArray(manifest.allowedHosts) || manifest.allowedHosts.length !== 0) {
    throw new ReleaseError(
      "BUNDLE_ALLOWED_HOSTS_NOT_EMPTY",
      `Bundle allowedHosts must be empty []; got ${JSON.stringify(manifest.allowedHosts)}.`,
    );
  }

  const declared = manifest.declaredAccess;
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) {
    throw new ReleaseError("BUNDLE_INVALID_DECLARED_ACCESS", "Bundle manifest.declaredAccess is missing.");
  }
  const declaredDomains = Object.keys(declared).sort();
  if (declaredDomains.length !== 1 || declaredDomains[0] !== "admin") {
    throw new ReleaseError(
      "BUNDLE_DECLARED_ACCESS_MISMATCH",
      `Bundle declaredAccess domains [${declaredDomains.join(", ")}] must be ["admin"] only.`,
    );
  }
  const adminAccessKeys = Object.keys(declared.admin || {}).sort();
  if (
    adminAccessKeys.length !== 2 ||
    adminAccessKeys[0] !== "editorDraftPatch" ||
    adminAccessKeys[1] !== "editorDraftRead"
  ) {
    throw new ReleaseError(
      "BUNDLE_DECLARED_ACCESS_MISMATCH",
      `Bundle declaredAccess.admin keys [${adminAccessKeys.join(", ")}] must be ["editorDraftPatch", "editorDraftRead"].`,
    );
  }

  if (!Array.isArray(manifest.routes) || manifest.routes.length === 0) {
    throw new ReleaseError("BUNDLE_INVALID_ROUTES", "Bundle manifest.routes must be a non-empty array.");
  }
  for (const route of manifest.routes) {
    if (!route || typeof route !== "object") {
      throw new ReleaseError("BUNDLE_INVALID_ROUTES", "Bundle manifest contains malformed route entry.");
    }
    if (route.public === true) {
      throw new ReleaseError(
        "BUNDLE_PUBLIC_ROUTE_FORBIDDEN",
        `Bundle route "${String(route.name)}" must not be public.`,
      );
    }
    if (typeof route.permission !== "string" || route.permission.length === 0) {
      throw new ReleaseError(
        "BUNDLE_ROUTE_PERMISSION_MISSING",
        `Bundle route "${String(route.name)}" is missing an explicit permission.`,
      );
    }
  }

  const panels = manifest.admin?.editorPanels;
  if (!Array.isArray(panels) || !panels.some((p) => p?.id === "canvas")) {
    throw new ReleaseError("BUNDLE_MISSING_EDITOR_PANEL", "Bundle manifest is missing the 'canvas' editor panel.");
  }
  const canvasPanel = panels.find((p) => p.id === "canvas");
  if (!Array.isArray(canvasPanel.collections) || canvasPanel.collections.join(",") !== "pages") {
    throw new ReleaseError(
      "BUNDLE_PANEL_SCOPE_MISMATCH",
      `Canvas editor panel must target collections ["pages"]; got ${JSON.stringify(canvasPanel.collections)}.`,
    );
  }
  const readFields = [...(canvasPanel.draft?.read?.fields || [])].sort().join(",");
  const patchFields = [...(canvasPanel.draft?.patch?.fields || [])].sort().join(",");
  if (readFields !== "layout,title" || patchFields !== "layout,title") {
    throw new ReleaseError(
      "BUNDLE_PANEL_SCOPE_MISMATCH",
      `Canvas editor panel draft fields must be ["title","layout"] for read and patch; got read=[${readFields}] patch=[${patchFields}].`,
    );
  }

  return {
    slug: manifest.id,
    version: manifest.version,
    compressedBytes: buf.byteLength,
    decompressedBytes: tarBytes.byteLength,
    aggregateFileBytes: parsed.aggregateFileBytes,
    fileCount: parsed.fileCount,
    tarEntryCount: parsed.tarEntryCount,
    sha256: computeSha256Hex(buf),
    multihash: computeSha256Multihash(buf),
    files: fileDigests,
    headroom: {
      softFileBytes: limits.softFileBytes,
      hardFileBytes: limits.hardFileBytes,
      largestFileName,
      largestFileBytes,
      softHeadroomBytes: limits.softFileBytes - largestFileBytes,
      hardHeadroomBytes: limits.hardFileBytes - largestFileBytes,
      compressedHeadroomBytes: limits.compressedBytes - buf.byteLength,
      aggregateHeadroomBytes: limits.aggregateFileBytes - parsed.aggregateFileBytes,
    },
    manifest,
  };
}

/**
 * Compares two inner-file digest maps (filename -> { bytes, sha256 }) to detect
 * conflicting immutable artifacts across retries even when gzip/tar mtimes differ.
 */
export function compareBundleFileDigests(expectedFiles, actualFiles) {
  const expectedNames = Object.keys(expectedFiles || {}).sort();
  const actualNames = Object.keys(actualFiles || {}).sort();
  if (
    expectedNames.length !== actualNames.length ||
    expectedNames.some((name, i) => name !== actualNames[i])
  ) {
    return {
      match: false,
      reason: `Archive file list differs: expected [${expectedNames.join(", ")}], got [${actualNames.join(", ")}].`,
    };
  }
  for (const name of expectedNames) {
    const exp = expectedFiles[name];
    const act = actualFiles[name];
    if (!exp || !act || exp.bytes !== act.bytes || exp.sha256 !== act.sha256) {
      return {
        match: false,
        reason: `File "${name}" differs: expected ${exp?.bytes}B/${exp?.sha256}, got ${act?.bytes}B/${act?.sha256}.`,
      };
    }
  }
  return { match: true };
}

async function fetchWithRetry(url, init, { fetchImpl = fetch, retryDelaysMs = [1000, 2000], timeoutMs = 15_000 } = {}) {
  const maxAttempts = retryDelaysMs.length + 1;
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.status === 429 || resp.status >= 500) {
        lastErr = new ReleaseError("TRANSIENT_HTTP_ERROR", `HTTP ${resp.status} from ${url} (attempt ${attempt}/${maxAttempts})`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, retryDelaysMs[attempt - 1]));
          continue;
        }
        throw lastErr;
      }
      return resp;
    } catch (err) {
      if (err instanceof ReleaseError && err.code !== "TRANSIENT_HTTP_ERROR") throw err;
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, retryDelaysMs[attempt - 1]));
        continue;
      }
      throw new ReleaseError(
        "TRANSPORT_ERROR",
        `Request to ${url} failed after ${maxAttempts} attempts: ${err?.message || String(err)}`,
      );
    }
  }
  throw lastErr;
}

/**
 * Resolves the authoritative ATProto PDS endpoint for a did:plc publisher DID.
 * Enforces HTTPS unless an explicit test override `pdsUrlOverride` is passed.
 */
export async function resolvePdsEndpoint(
  did,
  {
    fetchImpl = fetch,
    plcDirectoryUrl = "https://plc.directory",
    pdsUrlOverride = "",
    allowInsecureOverride = false,
    retryDelaysMs = [1000, 2000],
  } = {},
) {
  if (!PLC_DID_RE.test(did || "")) {
    throw new ReleaseError("INVALID_PUBLISHER_DID", `Invalid did:plc publisher DID "${String(did)}".`);
  }
  if (pdsUrlOverride) {
    const parsed = new URL(pdsUrlOverride);
    if (parsed.protocol !== "https:" && !allowInsecureOverride) {
      throw new ReleaseError("INSECURE_PDS_ENDPOINT", `PDS override URL must use https: (${pdsUrlOverride}).`);
    }
    return parsed.origin;
  }

  const docUrl = `${plcDirectoryUrl.replace(/\/$/, "")}/${encodeURIComponent(did)}`;
  const resp = await fetchWithRetry(docUrl, { headers: { Accept: "application/json" } }, { fetchImpl, retryDelaysMs });
  if (resp.status !== 200) {
    throw new ReleaseError("DID_RESOLUTION_FAILED", `PLC directory returned HTTP ${resp.status} for ${did}.`);
  }
  let doc;
  try {
    doc = await resp.json();
  } catch {
    throw new ReleaseError("DID_RESOLUTION_FAILED", `PLC directory returned malformed JSON for ${did}.`);
  }
  if (!doc || doc.id !== did || !Array.isArray(doc.service)) {
    throw new ReleaseError("DID_RESOLUTION_FAILED", `DID document mismatch or missing services for ${did}.`);
  }
  const pdsService = doc.service.find(
    (s) => s && (s.id === "#atproto_pds" || s.type === "AtprotoPersonalDataServer"),
  );
  if (!pdsService || typeof pdsService.serviceEndpoint !== "string") {
    throw new ReleaseError("DID_RESOLUTION_FAILED", `DID document for ${did} has no #atproto_pds service endpoint.`);
  }
  let endpoint;
  try {
    endpoint = new URL(pdsService.serviceEndpoint);
  } catch {
    throw new ReleaseError("INVALID_PDS_ENDPOINT", `Invalid PDS serviceEndpoint "${pdsService.serviceEndpoint}".`);
  }
  if (endpoint.protocol !== "https:" && !allowInsecureOverride) {
    throw new ReleaseError("INSECURE_PDS_ENDPOINT", `PDS serviceEndpoint must use https: (${endpoint.href}).`);
  }
  return endpoint.origin;
}

/**
 * Probes the publisher PDS for `com.emdashcms.experimental.package.release/<slug>:<version>`.
 * Fails closed on auth errors, transport failures, malformed JSON, wrong record URI,
 * or non-RecordNotFound 4xx errors.
 */
export async function probePdsRelease({
  did,
  slug,
  version,
  pdsUrl,
  fetchImpl = fetch,
  retryDelaysMs = [1000, 2000],
}) {
  if (!PLC_DID_RE.test(did || "")) {
    throw new ReleaseError("INVALID_PUBLISHER_DID", `Invalid publisher DID "${String(did)}".`);
  }
  const rkey = `${slug}:${version}`;
  const expectedUri = `at://${did}/${RELEASE_COLLECTION}/${rkey}`;
  const url = new URL("/xrpc/com.atproto.repo.getRecord", pdsUrl);
  url.searchParams.set("repo", did);
  url.searchParams.set("collection", RELEASE_COLLECTION);
  url.searchParams.set("rkey", rkey);

  const resp = await fetchWithRetry(url.toString(), { headers: { Accept: "application/json" } }, { fetchImpl, retryDelaysMs });

  if (resp.status === 401 || resp.status === 403) {
    throw new ReleaseError("PDS_AUTH_ERROR", `PDS denied access (HTTP ${resp.status}) while probing ${expectedUri}.`);
  }

  if (resp.status === 400 || resp.status === 404) {
    const body = await resp.json().catch(() => null);
    if (body && body.error === "RecordNotFound") {
      return { state: "absent", expectedUri, rkey };
    }
    throw new ReleaseError(
      "PDS_PROBE_AMBIGUOUS",
      `PDS lookup returned HTTP ${resp.status} with error "${String(body?.error ?? "unknown")}" instead of RecordNotFound.`,
    );
  }

  if (resp.status !== 200) {
    throw new ReleaseError("PDS_PROBE_ERROR", `Unexpected PDS HTTP status ${resp.status} for ${expectedUri}.`);
  }

  let record;
  try {
    record = await resp.json();
  } catch {
    throw new ReleaseError("PDS_MALFORMED_RESPONSE", `PDS returned malformed JSON for ${expectedUri}.`);
  }
  if (!record || record.uri !== expectedUri || !record.value || typeof record.value !== "object") {
    throw new ReleaseError(
      "PDS_IDENTITY_MISMATCH",
      `PDS record URI mismatch: expected "${expectedUri}", got "${String(record?.uri)}".`,
    );
  }
  return { state: "present", expectedUri, rkey, record };
}

const HARD_ACTION_FAILURE_REASONS = new Set([
  "PACKAGE_PROFILE_REQUIRED",
  "WORKLOAD_NOT_ALLOWED",
  "WORKLOAD_RATE_LIMITED",
  "REJECTED",
  "CANCELLED",
  "EXPIRED",
  "CONFLICT",
  "INVALID",
]);

/**
 * Evaluates the EmDash release-action step result fail-closed.
 * Never silently succeeds on approval-waiting, auth/policy/config failures,
 * wrong release URI, or ambiguous states. Allows PDS recovery ONLY when the
 * action timed out / lost connection (not a hard policy/rejection error) and
 * the subsequent PDS check verifies the exact fresh artifact landed.
 */
export function evaluatePublishActionOutcome({
  alreadyPublished,
  actionOutcome = "",
  actionState = "",
  actionReasonCode = "",
  actionReleaseUri = "",
  expectedReleaseUri,
}) {
  if (alreadyPublished) {
    return { mode: "retry", allowPdsRecovery: true };
  }

  if (actionReleaseUri && actionReleaseUri !== expectedReleaseUri) {
    throw new ReleaseError(
      "RELEASE_URI_MISMATCH",
      `Release action reported URI "${actionReleaseUri}" != expected "${expectedReleaseUri}".`,
    );
  }

  if (actionState === "awaiting_approval") {
    throw new ReleaseError(
      "RELEASE_AWAITING_APPROVAL",
      `Release is still awaiting publisher approval (not published). Approve the intent and re-run with action=retry-publish.`,
    );
  }

  const normalizedReason = String(actionReasonCode || "").toUpperCase();
  const normalizedState = String(actionState || "").toLowerCase();

  if (actionOutcome === "success") {
    if (normalizedState && normalizedState !== "published") {
      throw new ReleaseError(
        "RELEASE_AMBIGUOUS_STATE",
        `Release action exited cleanly with unexpected state "${actionState}" (expected "published").`,
      );
    }
    return { mode: "fresh", allowPdsRecovery: false };
  }

  if (
    HARD_ACTION_FAILURE_REASONS.has(normalizedReason) ||
    ["invalid", "rejected", "cancelled", "expired", "conflict"].includes(normalizedState)
  ) {
    throw new ReleaseError(
      "RELEASE_ACTION_FAILED",
      `EmDash release action failed with state="${actionState || "unknown"}" reason="${actionReasonCode || "unknown"}".`,
    );
  }

  // E.g. POLL_TIMEOUT or transient disconnect: allow verifyPublishedPdsRelease
  // to check whether the exact fresh artifact actually landed on the PDS.
  // If absent or mismatched, verifyPublishedPdsRelease will fail closed.
  return {
    mode: "fresh",
    allowPdsRecovery: true,
    actionFailureDetail: `outcome=${actionOutcome || "unknown"} state=${actionState || "unknown"} reason=${actionReasonCode || "unknown"}`,
  };
}

/**
 * Verifies a published EmDash Registry release record AND its actual PDS blob.
 * - Checks record URI, $type, package slug, version, publisher DID, gzip artifact,
 *   provenance sourceRepository, builderId, and SLSA predicateType.
 * - Downloads the blob via com.atproto.sync.getBlob, verifies exact byte length
 *   and SHA-256 multihash against the record, and runs full validatePluginBundleBytes.
 * - In "fresh" mode, requires exact outer archive multihash + size match AND
 *   inner file digest match against the locally built verified bundle.
 * - In "retry" mode (partial-success retry), requires byte-for-byte identical
 *   inner file digests (rejecting conflicting immutable artifacts) AND invokes
 *   the optional `verifyAttestation(blobBytes)` verifier (e.g. `gh attestation verify`).
 */
export async function verifyPublishedPdsRelease({
  did,
  slug,
  version,
  pdsUrl,
  expectedSourceRepo = EXPECTED_REPO_URL,
  expectedBuilderId,
  expectedArtifact,
  mode = "fresh",
  actionFailureDetail = "",
  verifyAttestation = null,
  fetchImpl = fetch,
  retryDelaysMs = [1000, 2000],
}) {
  const probe = await probePdsRelease({ did, slug, version, pdsUrl, fetchImpl, retryDelaysMs });
  if (probe.state !== "present") {
    throw new ReleaseError(
      "RELEASE_RECORD_MISSING",
      `Published release record ${probe.expectedUri} not found on PDS${actionFailureDetail ? ` (after release action failure: ${actionFailureDetail})` : ""}.`,
    );
  }

  const { record } = probe;
  const { value } = record;
  if (value.$type !== RELEASE_COLLECTION) {
    throw new ReleaseError(
      "PDS_IDENTITY_MISMATCH",
      `PDS record $type "${String(value.$type)}" != expected "${RELEASE_COLLECTION}".`,
    );
  }
  if (value.package !== slug || value.version !== version) {
    throw new ReleaseError(
      "PDS_IDENTITY_MISMATCH",
      `PDS record package/version "${String(value.package)}@${String(value.version)}" != expected "${slug}@${version}".`,
    );
  }

  const pkgArtifact = value.artifacts?.package;
  const blobCid = pkgArtifact?.blob?.ref?.$link;
  const blobSize = pkgArtifact?.blob?.size;
  const blobMime = pkgArtifact?.blob?.mimeType;
  const recordChecksum = pkgArtifact?.checksum;
  if (
    !blobCid ||
    typeof blobCid !== "string" ||
    typeof blobSize !== "number" ||
    !Number.isSafeInteger(blobSize) ||
    blobSize < 1 ||
    blobMime !== "application/gzip" ||
    typeof recordChecksum !== "string" ||
    !MULTIHASH_RE.test(recordChecksum)
  ) {
    throw new ReleaseError(
      "PDS_ARTIFACT_INVALID",
      `PDS record ${probe.expectedUri} is missing a valid gzip package blob or multihash checksum.`,
    );
  }

  const provenance = value.extensions?.[RELEASE_EXTENSION_NSID]?.provenance;
  if (!provenance || typeof provenance !== "object") {
    throw new ReleaseError(
      "PDS_PROVENANCE_MISSING",
      `PDS record ${probe.expectedUri} is missing releaseExtension provenance.`,
    );
  }
  if (provenance.sourceRepository !== expectedSourceRepo) {
    throw new ReleaseError(
      "PDS_PROVENANCE_MISMATCH",
      `PDS provenance sourceRepository "${String(provenance.sourceRepository)}" != expected "${expectedSourceRepo}".`,
    );
  }
  if (expectedBuilderId && provenance.builderId !== expectedBuilderId) {
    throw new ReleaseError(
      "PDS_PROVENANCE_MISMATCH",
      `PDS provenance builderId "${String(provenance.builderId)}" != expected "${expectedBuilderId}".`,
    );
  }
  if (provenance.predicateType !== SLSA_PREDICATE_TYPE) {
    throw new ReleaseError(
      "PDS_PROVENANCE_MISMATCH",
      `PDS provenance predicateType "${String(provenance.predicateType)}" != expected "${SLSA_PREDICATE_TYPE}".`,
    );
  }

  if (mode === "fresh" && expectedArtifact) {
    if (
      recordChecksum !== expectedArtifact.multihash ||
      blobSize !== expectedArtifact.compressedBytes
    ) {
      throw new ReleaseError(
        "CONFLICTING_IMMUTABLE_ARTIFACT",
        `Published PDS bundle (${recordChecksum}, ${blobSize} B) does not match prepared tarball (${expectedArtifact.multihash}, ${expectedArtifact.compressedBytes} B).`,
      );
    }
  }

  // Download the published blob and verify its bytes, multihash, archive contract,
  // and inner file equivalence.
  const blobUrl = new URL("/xrpc/com.atproto.sync.getBlob", pdsUrl);
  blobUrl.searchParams.set("did", did);
  blobUrl.searchParams.set("cid", blobCid);
  const blobResp = await fetchWithRetry(blobUrl.toString(), {}, { fetchImpl, retryDelaysMs, timeoutMs: 30_000 });
  if (blobResp.status === 401 || blobResp.status === 403) {
    throw new ReleaseError("PDS_AUTH_ERROR", `PDS denied blob download (HTTP ${blobResp.status}) for ${blobCid}.`);
  }
  if (blobResp.status !== 200) {
    throw new ReleaseError("PDS_BLOB_FETCH_FAILED", `PDS blob download failed (HTTP ${blobResp.status}) for ${blobCid}.`);
  }
  const blobBytes = Buffer.from(await blobResp.arrayBuffer());
  if (blobBytes.byteLength !== blobSize) {
    throw new ReleaseError(
      "PDS_BLOB_SIZE_MISMATCH",
      `Downloaded PDS blob size (${blobBytes.byteLength} B) != record blob.size (${blobSize} B).`,
    );
  }
  const actualBlobMultihash = computeSha256Multihash(blobBytes);
  if (actualBlobMultihash !== recordChecksum) {
    throw new ReleaseError(
      "PDS_BLOB_CHECKSUM_MISMATCH",
      `Downloaded PDS blob multihash (${actualBlobMultihash}) != record checksum (${recordChecksum}).`,
    );
  }

  const validated = await validatePluginBundleBytes(blobBytes, {
    expectedSlug: slug,
    expectedVersion: version,
  });

  if (expectedArtifact?.files) {
    const cmp = compareBundleFileDigests(expectedArtifact.files, validated.files);
    if (!cmp.match) {
      throw new ReleaseError(
        "CONFLICTING_IMMUTABLE_ARTIFACT",
        `Published PDS release ${slug}@${version} conflicts with locally built artifact: ${cmp.reason}`,
      );
    }
  }

  if (typeof verifyAttestation === "function") {
    await verifyAttestation(blobBytes, {
      uri: record.uri,
      cid: record.cid,
      blobCid,
      checksum: recordChecksum,
    });
  }

  return {
    status: mode === "retry" ? "already-published" : "published",
    uri: record.uri,
    cid: record.cid,
    slug,
    version,
    publisherDid: did,
    blobCid,
    blobSize,
    checksum: recordChecksum,
    builderId: provenance.builderId,
    sourceRepository: provenance.sourceRepository,
    validated,
  };
}

/**
 * Fail-closed 4-state npm registry probe + duplicate/conflict check + monotonic
 * dist-tag planner. Preserves 100% of Canvas's existing npm release safety rules.
 */
export async function probeAndPlanNpmPublish({
  pkgName = EXPECTED_NPM_PACKAGE,
  pkgVersion,
  releaseMode,
  actualSri,
  commitSha = "",
  registryUrl = "https://registry.npmjs.org",
  fetchImpl = fetch,
  retryDelaysMs = [1500, 3000],
}) {
  const encodedName = encodeURIComponent(pkgName);
  const url = `${registryUrl.replace(/\/$/, "")}/${encodedName}`;
  const resp = await fetchWithRetry(url, { headers: { Accept: "application/json" } }, { fetchImpl, retryDelaysMs });

  if (resp.status === 401 || resp.status === 403) {
    throw new ReleaseError("NPM_AUTH_ERROR", `npm registry denied probe (HTTP ${resp.status}) for ${pkgName}.`);
  }
  if (resp.status === 404) {
    throw new ReleaseError(
      "PACKAGE_ABSENT",
      `PACKAGE_ABSENT: ${pkgName} does not exist on npmjs.com yet. ` +
        `OIDC Trusted Publishing requires the package to exist first: run the 1-time bootstrap ` +
        `(publish a 0.0.0 placeholder with --access public, attach Trusted Publisher for ` +
        `dinkuskit/canvas workflow release.yml, require 2FA & disallow tokens), ` +
        `then re-run with action=retry-publish on tag v${pkgVersion}.`,
    );
  }
  if (resp.status !== 200) {
    throw new ReleaseError(
      "NPM_NON_RETRYABLE_HTTP",
      `npm registry returned non-retryable HTTP ${resp.status} for ${pkgName}.`,
    );
  }

  let doc;
  try {
    doc = await resp.json();
  } catch {
    throw new ReleaseError("INDETERMINATE_REGISTRY_DOC", `INDETERMINATE malformed JSON from npm registry for ${pkgName}.`);
  }
  if (!doc || doc.name !== pkgName || typeof doc.versions !== "object" || doc.versions === null) {
    throw new ReleaseError("INDETERMINATE_REGISTRY_DOC", `INDETERMINATE malformed registry document for ${pkgName}.`);
  }

  const existing = doc.versions[pkgVersion];
  if (existing) {
    if (existing.version !== pkgVersion) {
      throw new ReleaseError("NPM_METADATA_MISMATCH", `Registry metadata mismatch for ${pkgName}@${pkgVersion}.`);
    }
    if (existing.dist?.integrity !== actualSri) {
      throw new ReleaseError(
        "CONFLICTING_IMMUTABLE_ARTIFACT",
        `Refusing idempotent skip: ${pkgName}@${pkgVersion} on npm has dist.integrity=${String(existing.dist?.integrity)}, expected ${actualSri}.`,
      );
    }
    if (existing.gitHead && commitSha && existing.gitHead !== commitSha) {
      throw new ReleaseError(
        "CONFLICTING_IMMUTABLE_ARTIFACT",
        `Refusing idempotent skip: ${pkgName}@${pkgVersion} on npm has gitHead=${existing.gitHead}, expected ${commitSha}.`,
      );
    }
    if (!existing.dist?.attestations?.url) {
      throw new ReleaseError(
        "NPM_ATTESTATION_MISSING",
        `Refusing idempotent skip: ${pkgName}@${pkgVersion} exists on npm without an attestation record.`,
      );
    }
    const distTag = releaseMode === "beta" ? "beta" : "latest";
    return {
      action: "skip",
      status: "already-published",
      distTag,
    };
  }

  const incoming = parseSemver(pkgVersion);
  if (!incoming) {
    throw new ReleaseError("INVALID_SEMVER", `Unable to parse canonical incoming version "${pkgVersion}".`);
  }
  const channelHigherThanIncoming = (channelTag) => {
    const current = parseSemver(doc["dist-tags"]?.[channelTag]);
    return Boolean(current && compareSemver(current, incoming) > 0);
  };
  const archiveTag = `archive-${pkgVersion.replace(/[^0-9A-Za-z.-]/g, "-")}`;

  let effectiveTag;
  if (releaseMode === "beta") {
    effectiveTag = channelHigherThanIncoming("beta") ? archiveTag : "beta";
  } else if (channelHigherThanIncoming("latest")) {
    const maintTag = `release-${incoming.major}.${incoming.minor}`;
    effectiveTag = channelHigherThanIncoming(maintTag) ? archiveTag : maintTag;
  } else {
    effectiveTag = "latest";
  }

  return {
    action: "publish",
    status: "pending-publish",
    effectiveTag,
  };
}
