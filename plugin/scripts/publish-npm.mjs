#!/usr/bin/env node
// Re-verifies the downloaded @dinkuskit/canvas npm tarball SRI and manifest,
// runs the fail-closed 4-state npm registry probe + conflict/attestation check,
// and publishes via OIDC Trusted Publishing with --ignore-scripts --provenance.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  computeSha512Sri,
  probeAndPlanNpmPublish,
} from "./registry-release-lib.mjs";

const tarballPath = path.join(process.env.TARBALL_DIR, process.env.TARBALL_NAME);
const expectedSri = process.env.EXPECTED_SRI;
const pkgName = process.env.PKG_NAME;
const pkgVersion = process.env.PKG_VERSION;
const releaseMode = process.env.RELEASE_MODE;
const commitSha = process.env.GITHUB_SHA || "";
const registryUrl = process.env.NPM_REGISTRY_URL || "https://registry.npmjs.org";

// 1. Re-verify npm >= 11.5.1 in the OIDC publish job.
const npmVer = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
const vm = /^(\d+)\.(\d+)\.(\d+)/.exec(npmVer);
if (!vm) throw new Error(`Unable to parse npm version "${npmVer}"`);
const [nmaj, nmin, npat] = vm.slice(1).map(Number);
if (!(nmaj > 11 || (nmaj === 11 && (nmin > 5 || (nmin === 5 && npat >= 1))))) {
  throw new Error(`npm ${npmVer} < 11.5.1 required for OIDC Trusted Publishing.`);
}

// 2. Re-verify downloaded tarball SHA-512 SRI and embedded manifest.
const bytes = fs.readFileSync(tarballPath);
const actualSri = computeSha512Sri(bytes);
if (actualSri !== expectedSri) {
  throw new Error(`Tarball SRI mismatch: expected ${expectedSri}, got ${actualSri}`);
}
const packedPkg = JSON.parse(
  execFileSync("tar", ["-xOzf", tarballPath, "package/package.json"], { encoding: "utf8" }),
);
if (packedPkg.name !== pkgName || packedPkg.version !== pkgVersion || packedPkg.private === true) {
  throw new Error(`Tarball manifest mismatch: ${packedPkg.name}@${packedPkg.version}`);
}
if (!packedPkg.exports || typeof packedPkg.exports !== "object") {
  throw new Error("Tarball package.json is missing exports");
}

// 3. Fail-closed 4-state registry probe + duplicate/conflict check + monotonic dist-tag plan.
const plan = await probeAndPlanNpmPublish({
  pkgName,
  pkgVersion,
  releaseMode,
  actualSri,
  commitSha,
  registryUrl,
});

if (plan.action === "skip") {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=already-published\ndist_tag=${plan.distTag}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## npm: \`${pkgName}@${pkgVersion}\` already published (tarball integrity matched, attestation record present)\n`,
    );
  }
  console.log(`PUBLISHED (tarball integrity matched, attestation record present): ${pkgName}@${pkgVersion}; skipping.`);
  process.exit(0);
}

// 4. Publish the exact verified tarball with lifecycle scripts disabled.
console.log(`Publishing ${tarballPath} (${actualSri}) to --tag ${plan.effectiveTag} with npm ${npmVer}...`);
execFileSync(
  "npm",
  ["publish", tarballPath, "--ignore-scripts", "--provenance", "--access", "public", "--tag", plan.effectiveTag],
  { stdio: "inherit" },
);

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=published\ndist_tag=${plan.effectiveTag}\n`);
}
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `## Published \`${pkgName}@${pkgVersion}\` to npm (\`--tag ${plan.effectiveTag}\`)\n- Verified tarball SRI: \`${actualSri}\`\n`,
  );
}
