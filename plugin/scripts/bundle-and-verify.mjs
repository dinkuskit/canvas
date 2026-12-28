#!/usr/bin/env node
// Builds the dinkus-canvas EmDash Registry bundle ONCE (or re-verifies an
// already-built tarball with --verify-existing) and enforces all upstream hard
// limits, Canvas's 120 KiB/file soft headroom budget, and identity/capability
// invariants.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BUNDLE_LIMITS,
  computeSha256Hex,
  computeSha256Multihash,
  parsePluginManifestJsonc,
  validatePluginBundleBytes,
  validatePluginManifestIdentity,
} from "./registry-release-lib.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultPluginDir = path.resolve(scriptDir, "..");

function parseArgs(argv) {
  const args = {
    pluginDir: defaultPluginDir,
    outDir: "",
    verifyExisting: "",
    metaPath: "",
    expectedVersion: "",
    expectedSha256: "",
    expectedMultihash: "",
    expectedSize: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case "--plugin-dir":
        args.pluginDir = path.resolve(next);
        i++;
        break;
      case "--out-dir":
        args.outDir = path.resolve(next);
        i++;
        break;
      case "--verify-existing":
        args.verifyExisting = path.resolve(next);
        i++;
        break;
      case "--meta-path":
        args.metaPath = path.resolve(next);
        i++;
        break;
      case "--expected-version":
        args.expectedVersion = next;
        i++;
        break;
      case "--expected-sha256":
        args.expectedSha256 = next;
        i++;
        break;
      case "--expected-multihash":
        args.expectedMultihash = next;
        i++;
        break;
      case "--expected-size":
        args.expectedSize = next;
        i++;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const manifestSource = fs.readFileSync(path.join(args.pluginDir, "emdash-plugin.jsonc"), "utf8");
const pluginManifest = parsePluginManifestJsonc(manifestSource);
const identity = validatePluginManifestIdentity(pluginManifest);

const pluginPkg = JSON.parse(fs.readFileSync(path.join(args.pluginDir, "package.json"), "utf8"));
const expectedVersion = args.expectedVersion || String(pluginPkg.version || "");

let tarballPath;
if (args.verifyExisting) {
  tarballPath = args.verifyExisting;
} else {
  const outDir = args.outDir || path.join(args.pluginDir, ".bundle-release");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const cliApiPath = path.join(args.pluginDir, "node_modules/@emdash-cms/plugin-cli/dist/api.mjs");
  const { bundlePlugin } = await import(pathToFileURL(cliApiPath).href);
  const artifact = await bundlePlugin({ dir: args.pluginDir, outDir });
  if (!artifact?.tarballPath) {
    throw new Error("emdash-plugin bundlePlugin did not return tarballPath");
  }
  tarballPath = artifact.tarballPath;
}

const bytes = fs.readFileSync(tarballPath);
const actualSha256 = computeSha256Hex(bytes);
const actualMultihash = computeSha256Multihash(bytes);

if (args.expectedSha256 && actualSha256 !== args.expectedSha256) {
  throw new Error(`Bundle SHA-256 mismatch: expected ${args.expectedSha256}, got ${actualSha256}`);
}
if (args.expectedMultihash && actualMultihash !== args.expectedMultihash) {
  throw new Error(`Bundle multihash mismatch: expected ${args.expectedMultihash}, got ${actualMultihash}`);
}
if (args.expectedSize && bytes.byteLength !== Number(args.expectedSize)) {
  throw new Error(`Bundle byte size mismatch: expected ${args.expectedSize}, got ${bytes.byteLength}`);
}

const validated = await validatePluginBundleBytes(bytes, {
  expectedSlug: identity.slug,
  expectedVersion,
  enforceSoftLimit: true,
});

const bundleName = path.basename(tarballPath);
const meta = {
  slug: validated.slug,
  version: validated.version,
  publisherDid: identity.publisherDid,
  repoUrl: identity.repoUrl,
  bundleName,
  compressedBytes: validated.compressedBytes,
  decompressedBytes: validated.decompressedBytes,
  aggregateFileBytes: validated.aggregateFileBytes,
  fileCount: validated.fileCount,
  tarEntryCount: validated.tarEntryCount,
  sha256: validated.sha256,
  multihash: validated.multihash,
  files: validated.files,
  headroom: validated.headroom,
  limits: BUNDLE_LIMITS,
};

if (args.metaPath) {
  fs.mkdirSync(path.dirname(args.metaPath), { recursive: true });
  fs.writeFileSync(args.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
} else if (!args.verifyExisting) {
  const defaultMeta = path.join(path.dirname(tarballPath), "bundle-meta.json");
  fs.writeFileSync(defaultMeta, `${JSON.stringify(meta, null, 2)}\n`);
}

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `plugin_slug=${meta.slug}`,
      `plugin_version=${meta.version}`,
      `plugin_publisher_did=${meta.publisherDid}`,
      `plugin_bundle_name=${meta.bundleName}`,
      `plugin_bundle_path=${tarballPath}`,
      `plugin_bundle_size=${meta.compressedBytes}`,
      `plugin_bundle_sha256=${meta.sha256}`,
      `plugin_bundle_multihash=${meta.multihash}`,
      `plugin_largest_file=${meta.headroom.largestFileName}`,
      `plugin_largest_file_bytes=${meta.headroom.largestFileBytes}`,
      `plugin_soft_headroom_bytes=${meta.headroom.softHeadroomBytes}`,
      `plugin_hard_headroom_bytes=${meta.headroom.hardHeadroomBytes}`,
    ].join("\n") + "\n",
  );
}

console.log(
  `Verified EmDash plugin bundle ${bundleName}: slug=${meta.slug} version=${meta.version} ` +
    `compressed=${meta.compressedBytes}B/${BUNDLE_LIMITS.compressedBytes}B ` +
    `largest=${meta.headroom.largestFileName}(${meta.headroom.largestFileBytes}B, ` +
    `soft_headroom=${meta.headroom.softHeadroomBytes}B/120KiB, hard_headroom=${meta.headroom.hardHeadroomBytes}B/128KiB) ` +
    `files=${Object.keys(meta.files).join(",")} multihash=${meta.multihash}`,
);
