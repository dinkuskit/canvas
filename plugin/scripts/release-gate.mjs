#!/usr/bin/env node
// Fail-closed release gate for @dinkuskit/canvas (npm) and dinkus-canvas (EmDash Registry).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  evaluateReleaseGate,
  parsePluginManifestJsonc,
} from "./registry-release-lib.mjs";

const rootDir = path.resolve(process.env.CANVAS_ROOT_DIR || process.cwd());
const eventName = process.env.EVENT_NAME || process.env.GITHUB_EVENT_NAME || "";
const dispatchAction = process.env.DISPATCH_ACTION || "";
const repository = process.env.GITHUB_REPOSITORY_VAL || process.env.GITHUB_REPOSITORY || "";
const repositoryVisibility = process.env.REPO_VISIBILITY || "";
const ref = process.env.GITHUB_REF_VAL || process.env.GITHUB_REF || "";
const githubSha = process.env.GITHUB_SHA_VAL || process.env.GITHUB_SHA || "";

const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const pluginPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "plugin/package.json"), "utf8"));
const pluginManifest = parsePluginManifestJsonc(
  fs.readFileSync(path.join(rootDir, "plugin/emdash-plugin.jsonc"), "utf8"),
);

let tagCommit = process.env.TAG_COMMIT_OVERRIDE || "";
let headCommit = process.env.HEAD_COMMIT_OVERRIDE || "";
if (ref.startsWith("refs/tags/v") && (!tagCommit || !headCommit)) {
  tagCommit = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: rootDir,
    encoding: "utf8",
  }).trim();
  headCommit = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: rootDir,
    encoding: "utf8",
  }).trim();
}

const result = evaluateReleaseGate({
  eventName,
  dispatchAction,
  repository,
  repositoryVisibility,
  ref,
  githubSha,
  tagCommit,
  headCommit,
  rootPkg,
  pluginPkg,
  pluginManifest,
});

for (const warning of result.warnings) {
  console.warn(`::warning::${warning}`);
}

const outputs = [
  `target_version=${result.targetVersion}`,
  `plugin_target_version=${result.pluginTargetVersion}`,
  `release_mode=${result.releaseMode}`,
  `planned_dist_tag=${result.plannedDistTag}`,
  `dry_run=${result.isDryRun ? "true" : "false"}`,
  `publish_npm=${result.publishNpm ? "true" : "false"}`,
  `publish_registry=${result.publishRegistry ? "true" : "false"}`,
  `version_aligned=${result.versionAligned ? "true" : "false"}`,
  `plugin_slug=${result.pluginSlug}`,
  `plugin_publisher_did=${result.publisherDid}`,
  `plugin_repo_url=${result.repoUrl}`,
];

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${outputs.join("\n")}\n`);
}

console.log(
  `Gate passed: ref=${ref} npm_version=${result.targetVersion} plugin_version=${result.pluginTargetVersion} ` +
    `mode=${result.releaseMode} dry_run=${result.isDryRun} publish_npm=${result.publishNpm} ` +
    `publish_registry=${result.publishRegistry} slug=${result.pluginSlug}`,
);
