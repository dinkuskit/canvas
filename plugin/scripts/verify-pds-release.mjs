#!/usr/bin/env node
// Probes and verifies EmDash Registry releases on the publisher's ATProto PDS.
// Supports:
//   --mode probe   (pre-publish check -> already_published=true|false, pds_url=...)
//   --mode verify  (post-publish / retry verification -> blob download, archive
//                   validation, inner-file digest equivalence, and optional
//                   `gh attestation verify` on retries)

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EXPECTED_REPO_URL,
  RELEASE_COLLECTION,
  evaluatePublishActionOutcome,
  probePdsRelease,
  resolvePdsEndpoint,
  verifyPublishedPdsRelease,
} from "./registry-release-lib.mjs";

function parseArgs(argv) {
  const args = {
    mode: "",
    metaPath: "",
    did: process.env.PUBLISHER_DID || "",
    slug: process.env.EXPECTED_SLUG || "",
    version: process.env.EXPECTED_VERSION || "",
    pdsUrl: process.env.PDS_URL || "",
    plcDirectoryUrl: process.env.PLC_DIRECTORY_URL || "https://plc.directory",
    allowInsecurePds: process.env.ALLOW_INSECURE_PDS === "true",
    sourceRepo: process.env.EXPECTED_SOURCE_REPO || EXPECTED_REPO_URL,
    builderId: process.env.EXPECTED_BUILDER || "",
    alreadyPublished: process.env.ALREADY_PUBLISHED === "true",
    actionOutcome: process.env.ACTION_OUTCOME || "",
    actionState: process.env.ACTION_STATE || "",
    actionReasonCode: process.env.ACTION_REASON_CODE || "",
    actionReleaseUri: process.env.ACTION_RELEASE_URI || "",
    verifyAttestation: false,
    githubRepo: process.env.GITHUB_REPOSITORY || "",
    signerWorkflow: process.env.SIGNER_WORKFLOW || "",
    sourceRef: process.env.GITHUB_REF || "",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case "--mode":
        args.mode = next;
        i++;
        break;
      case "--meta":
        args.metaPath = path.resolve(next);
        i++;
        break;
      case "--verify-attestation":
        args.verifyAttestation = true;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (args.mode !== "probe" && args.mode !== "verify") {
    throw new Error(`Expected --mode probe or --mode verify; got "${args.mode}".`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
let expectedArtifact = null;
if (args.metaPath) {
  expectedArtifact = JSON.parse(fs.readFileSync(args.metaPath, "utf8"));
  if (!args.did) args.did = expectedArtifact.publisherDid;
  if (!args.slug) args.slug = expectedArtifact.slug;
  if (!args.version) args.version = expectedArtifact.version;
}

const pdsUrl = await resolvePdsEndpoint(args.did, {
  plcDirectoryUrl: args.plcDirectoryUrl,
  pdsUrlOverride: args.pdsUrl,
  allowInsecureOverride: args.allowInsecurePds,
});

if (args.mode === "probe") {
  const probe = await probePdsRelease({
    did: args.did,
    slug: args.slug,
    version: args.version,
    pdsUrl,
  });
  const already = probe.state === "present";
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `already_published=${already ? "true" : "false"}`,
        `pds_url=${pdsUrl}`,
        `expected_uri=${probe.expectedUri}`,
      ].join("\n") + "\n",
    );
  }
  console.log(`PDS probe for ${probe.expectedUri} via ${pdsUrl}: state=${probe.state}`);
  process.exit(0);
}

const expectedUri = `at://${args.did}/${RELEASE_COLLECTION}/${args.slug}:${args.version}`;
const outcomePlan = evaluatePublishActionOutcome({
  alreadyPublished: args.alreadyPublished,
  actionOutcome: args.actionOutcome,
  actionState: args.actionState,
  actionReasonCode: args.actionReasonCode,
  actionReleaseUri: args.actionReleaseUri,
  expectedReleaseUri: expectedUri,
});

const verifyAttestation =
  args.verifyAttestation && outcomePlan.mode === "retry"
    ? async (blobBytes) => {
        if (!args.githubRepo || !args.signerWorkflow || !args.sourceRef) {
          throw new Error(
            "Attestation verification requires GITHUB_REPOSITORY, SIGNER_WORKFLOW, and GITHUB_REF.",
          );
        }
        const tempDir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "canvas-pds-blob-"));
        const publishedPath = path.join(tempDir, `${args.slug}-${args.version}.tar.gz`);
        try {
          fs.writeFileSync(publishedPath, blobBytes);
          execFileSync(
            "gh",
            [
              "attestation",
              "verify",
              publishedPath,
              "--repo",
              args.githubRepo,
              "--signer-workflow",
              args.signerWorkflow,
              "--source-ref",
              args.sourceRef,
              "--deny-self-hosted-runners",
            ],
            { stdio: "inherit" },
          );
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }
    : null;

const verified = await verifyPublishedPdsRelease({
  did: args.did,
  slug: args.slug,
  version: args.version,
  pdsUrl,
  expectedSourceRepo: args.sourceRepo,
  expectedBuilderId: args.builderId,
  expectedArtifact,
  mode: outcomePlan.mode,
  actionFailureDetail: outcomePlan.actionFailureDetail || "",
  verifyAttestation,
});

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `status=${verified.status}`,
      `release_uri=${verified.uri}`,
      `release_cid=${verified.cid}`,
      `blob_checksum=${verified.checksum}`,
    ].join("\n") + "\n",
  );
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const headline =
    verified.status === "already-published"
      ? `## EmDash Registry: \`${verified.slug}@${verified.version}\` already published (blob, manifest, inner files, and attestation verified)`
      : `## Published \`${verified.slug}@${verified.version}\` to EmDash Registry`;
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      headline,
      `- Release URI: \`${verified.uri}\``,
      `- Publisher DID: \`${verified.publisherDid}\``,
      `- Blob multihash: \`${verified.checksum}\` (${verified.blobSize} B)`,
      `- Provenance builder: \`${verified.builderId}\``,
    ].join("\n") + "\n",
  );
}

console.log(
  `Verified EmDash Registry release (${verified.status}): ${verified.uri} ` +
    `checksum=${verified.checksum} size=${verified.blobSize}B`,
);
